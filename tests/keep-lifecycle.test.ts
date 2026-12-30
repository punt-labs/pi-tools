import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import keep from "../extensions/keep.js";
import * as registry from "../lib/registry.js";
import { wakeScheduler } from "../lib/wake-scheduler.js";

const available = spawnSync("tmux", ["-V"]).status === 0;
describe.skipIf(!available)("private tmux session lifecycle", () => {
	let dir: string;
	const tools = new Map<
		string,
		(id: string, args: object) => Promise<{ content: { text: string }[] }>
	>();
	let command: (args: string, ctx: object) => Promise<void>;
	const notify = vi.fn();
	const ctx = { ui: { notify } };
	const run = async (tool: string, args: object = {}) => {
		const execute = tools.get(tool);
		if (!execute) throw new Error(`Missing ${tool}`);
		return (await execute("id", args)).content[0].text;
	};
	const tmux = (...args: string[]) =>
		execFileSync("tmux", args, { timeout: 2000, encoding: "utf8" });
	beforeEach(() => {
		dir = mkdtempSync("/tmp/pit-");
		writeFileSync(
			join(dir, "tmux"),
			'#!/bin/sh\nexec "$REAL_TMUX" -S "$TEST_SOCKET" -f /dev/null "$@"\n',
			{ mode: 0o700 },
		);
		writeFileSync(join(dir, "watch"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o700 });
		vi.stubEnv("REAL_TMUX", execFileSync("which", ["tmux"], { encoding: "utf8" }).trim());
		vi.stubEnv("TEST_SOCKET", join(dir, "server"));
		vi.stubEnv("PATH", dir + ":" + String(process.env.PATH));
		keep({
			on: vi.fn(),
			registerTool: (t: { name: string; execute: NonNullable<ReturnType<typeof tools.get>> }) =>
				tools.set(t.name, t.execute),
			registerCommand: (_: string, c: { handler: typeof command }) => {
				command = c.handler;
			},
		} as unknown as Parameters<typeof keep>[0]);
		tmux("new-session", "-d", "-s", "keep-job-other", "sleep 60");
	});
	afterEach(() => {
		try {
			if (dir && process.env.REAL_TMUX)
				for (const socket of ["server", "server-new"]) {
					const result = spawnSync(
						process.env.REAL_TMUX,
						["-S", join(dir, socket), "kill-server"],
						{ timeout: 2000, killSignal: "SIGKILL", encoding: "utf8" },
					);
					if (
						result.status !== 0 &&
						!/no server running|No such file or directory/.test(result.stderr)
					)
						throw new Error(`Private tmux cleanup failed: ${result.stderr}`);
				}
		} finally {
			vi.unstubAllEnvs();
			registry.clear();
			wakeScheduler.shutdown();
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("forgets exited runs without touching prefix matches or leaving delayed captures", async () => {
		expect(await run("keep_run", { name: "job", command: "sleep 60" })).toBe("Started: job");
		await run("keep_after", { name: "job", seconds: 60, message: "old" });
		tmux("kill-session", "-t", "=keep-job");
		const cancel = vi.spyOn(wakeScheduler, "cancel");
		expect(await run("keep_list")).toBe("No active keep sessions");
		expect(cancel).toHaveBeenCalledWith("after:job");
		cancel.mockRestore();
		expect(await run("keep_run", { name: "job", command: "sleep 60" })).toBe("Started: job");
		await command("stop job", ctx);
		tmux("has-session", "-t", "=keep-job-other");
	});
	it("allows immediate reuse and prunes ended manual watches through /keep list", async () => {
		await command("run job sleep 60", ctx);
		tmux("kill-session", "-t", "=keep-job");
		expect(
			await run("keep_watch", { name: "job", command: "date", interval: 30, wake: "never" }),
		).toContain("Started watch");
		tmux("kill-session", "-t", "=keep-job");
		await command("list", ctx);
		expect(notify).toHaveBeenLastCalledWith("No active keep sessions", "info");
	});
	it("uses the original session for send and capture, retaining it after a failed inventory", async () => {
		await command("run job cat", ctx);
		const path = process.env.PATH;
		vi.stubEnv("PATH", dir + "/missing");
		expect(await run("keep_list")).toContain("Cannot verify");
		vi.stubEnv("PATH", path);
		expect(await run("keep_send", { name: "job", text: "hello" })).toBe("Sent to job");
		await vi.waitFor(async () =>
			expect(await run("keep_capture", { name: "job" })).toContain("hello"),
		);
		expect(await run("keep_stop", { name: "job" })).toBe("Stopped: job");
	});
	it("rejects a replacement server between inventory and stop", async () => {
		await command("run job sleep 60", ctx);
		writeFileSync(
			join(dir, "tmux"),
			`#!/bin/sh
server() { "$REAL_TMUX" -S "$TEST_SOCKET" -f /dev/null "$@"; }
if [ "$1" = list-sessions ]; then
 server "$@"
 server kill-server
 export TEST_SOCKET="$TEST_SOCKET-new"
 server new-session -d -s keep-job-other 'sleep 60'
 server new-session -d -s keep-job 'sleep 60'
else
 export TEST_SOCKET="$TEST_SOCKET-new"
 server "$@"
fi
`,
		);
		try {
			expect(await run("keep_stop", { name: "job" })).not.toBe("Stopped: job");
			tmux("has-session", "-t", "=keep-job");
		} finally {
			writeFileSync(
				join(dir, "tmux"),
				'#!/bin/sh\nexec "$REAL_TMUX" -S "$TEST_SOCKET-new" -f /dev/null "$@"\n',
			);
		}
	});
	it("retains ownership after losing both launch and first inventory replies", async () => {
		writeFileSync(
			join(dir, "tmux"),
			`#!/bin/sh
if [ "$1" = new-session ]; then exec "$REAL_TMUX" -S "$TEST_SOCKET" "$@" >/dev/null; fi
if [ "$1" = list-sessions ] && [ ! -e "$TEST_SOCKET-once" ]; then touch "$TEST_SOCKET-once"; exit 2; fi
exec "$REAL_TMUX" -S "$TEST_SOCKET" "$@"
`,
		);
		const outcome = await run("keep_run", { name: "job", command: "cat" });
		expect(await run("keep_list")).toContain("job [run]");
		expect(outcome).toContain("unconfirmed");
		expect(await run("keep_stop", { name: "job" })).toBe("Stopped: job");
	});
	it("bounds tmux arguments for long input and submits once", async () => {
		await command("run job cat", ctx);
		writeFileSync(
			join(dir, "tmux"),
			`#!/bin/sh
if [ "$1" = if-shell ]; then
 [ "\${#6}" -lt 32000 ] || exit 2
 echo "$6" >> "$TEST_SOCKET-chunks"
 exit 0
fi
exec "$REAL_TMUX" -S "$TEST_SOCKET" "$@"
`,
		);
		const text = "a".repeat(50000);
		expect(await run("keep_send", { name: "job", text })).toBe("Sent to job");
		const sent = readFileSync(join(dir, "server-chunks"), "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split(" -H ")[1])
			.join(" ");
		expect(sent).toBe("61 ".repeat(50000) + "0d");
	});
	it("releases the reservation when the environment exceeds spawn limits", async () => {
		vi.stubEnv("KEEP_OVERSIZE", "x".repeat(3 * 1024 * 1024));
		try {
			await run("keep_run", { name: "job", command: "cat" });
		} finally {
			vi.stubEnv("KEEP_OVERSIZE", undefined);
		}
		expect(registry.has("job")).toBe(false);
	});
	it("releases names and schedules no watches when tmux cannot spawn", async () => {
		const path = process.env.PATH;
		vi.stubEnv("PATH", dir + "/missing");
		const message = await run("keep_watch", { name: "job", interval: 60, command: "date" });
		vi.stubEnv("PATH", path);
		expect(registry.has("job")).toBe(false);
		expect(wakeScheduler.has("watch:job")).toBe(false);
		expect(message).toContain("Failed to start");
		expect(await run("keep_run", { name: "job", command: "cat" })).toBe("Started: job");
	});
	it("serializes whole lines across concurrent sends to one session", async () => {
		await command("run job cat", ctx);
		writeFileSync(
			join(dir, "tmux"),
			`#!/bin/sh
if [ "$1" = if-shell ]; then
 echo "$6" >> "$TEST_SOCKET-lines"
 case "$6" in *'61 61'*) touch "$TEST_SOCKET-started"; sleep 0.2 ;; esac
 exit 0
fi
exec "$REAL_TMUX" -S "$TEST_SOCKET" "$@"
`,
		);
		const first = run("keep_send", { name: "job", text: "a".repeat(4097) });
		await vi.waitFor(() => expect(existsSync(join(dir, "server-started"))).toBe(true));
		const second = run("keep_send", { name: "job", text: "b" });
		expect(await Promise.all([first, second])).toEqual(["Sent to job", "Sent to job"]);
		const lines = readFileSync(join(dir, "server-lines"), "utf8").trim().split("\n");
		expect(lines.map((line) => line.split(" -H ")[1].slice(-5))).toEqual([
			"61 61",
			"61 0d",
			"62 0d",
		]);
	});
	it("recovers a lost launch reply without replay", async () => {
		writeFileSync(
			join(dir, "tmux"),
			'#!/bin/sh\nif [ "$1" = new-session ]; then exec "$REAL_TMUX" -S "$TEST_SOCKET" "$@" >/dev/null; fi\nexec "$REAL_TMUX" -S "$TEST_SOCKET" "$@"\n',
		);
		expect(await run("keep_run", { name: "job", command: "cat" })).toBe("Started: job");
		expect(await run("keep_stop", { name: "job" })).toBe("Stopped: job");
	});
	it("does not stop another session that reused a stale name", async () => {
		await command("run job sleep 60", ctx);
		tmux("kill-session", "-t", "=keep-job");
		tmux("new-session", "-d", "-s", "keep-job", "sleep 60");
		expect(await run("keep_stop", { name: "job" })).toContain("Unknown kept session");
		tmux("has-session", "-t", "=keep-job");
	});
});
