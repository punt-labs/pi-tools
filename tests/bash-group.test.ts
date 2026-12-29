import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

vi.mock(import("node:child_process"), { spy: true });
import { createGuardedBashOperations } from "../lib/bash-operations.js";

const signalGroup = process.kill.bind(process);
let cleanupGroup: number | undefined;

afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(execFile).mockClear();
	vi.mocked(execFileSync).mockClear();
	const group = cleanupGroup;
	cleanupGroup = undefined;
	if (group === undefined) return;
	try {
		signalGroup(group, "SIGKILL");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
});

function denied() {
	return Object.assign(new Error("kill EPERM"), { code: "EPERM" });
}

it("does not signal an already killed group again when its leader exits", async () => {
	const original = process.kill.bind(process);
	let kills = 0;
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid < 0 && signal === "SIGKILL" && ++kills > 1) throw denied();
		return original(pid, signal);
	});
	const controller = new AbortController();
	const command = createGuardedBashOperations().exec("printf ready; exec sleep 5", process.cwd(), {
		signal: controller.signal,
		onData: () => controller.abort(),
	});
	await expect(command).rejects.toThrow("aborted");
	expect(kills).toBe(1);
	expect(execFileSync).not.toHaveBeenCalled();
	expect(execFile).toHaveBeenCalledOnce();
	expect(vi.mocked(execFile).mock.calls[0][0]).toBe(
		existsSync("/bin/ps") ? "/bin/ps" : "/run/current-system/sw/bin/ps",
	);
});

it("preserves cancellation when ps fails after a successful kill", async () => {
	vi.mocked(execFile).mockImplementationOnce(() => {
		throw new Error("ps unavailable");
	});
	const controller = new AbortController();
	const command = createGuardedBashOperations().exec("printf ready; exec sleep 5", process.cwd(), {
		signal: controller.signal,
		onData: () => controller.abort(),
	});
	await expect(command).rejects.toThrow("aborted");
	expect(execFile).toHaveBeenCalledOnce();
});

it.each([false, true])(
	"reports a surviving group member after partial delivery (ps fails: %s)",
	async (probeFails) => {
		if (probeFails) {
			vi.mocked(execFile).mockImplementationOnce(() => {
				throw new Error("ps unavailable");
			});
		}
		const original = process.kill.bind(process);
		const attempts: number[] = [];
		vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid < 0 && signal === "SIGKILL") {
				cleanupGroup = pid;
				attempts.push(pid);
				if (attempts.length > 1) throw denied();
				// Simulate partial delivery: the leader dies while its short-lived child remains.
				return original(-pid, signal);
			}
			return original(pid, signal);
		});
		const controller = new AbortController();
		const command = createGuardedBashOperations().exec(
			"sleep 3 & printf ready; wait",
			process.cwd(),
			{ signal: controller.signal, onData: () => controller.abort() },
		);
		await expect(command).rejects.toThrow("kill EPERM");
		expect(attempts).toEqual([cleanupGroup, cleanupGroup]);
		expect(execFile).toHaveBeenCalledTimes(probeFails ? 1 : 2);
	},
);

it("reports a real permission error while the leader is live", async () => {
	const original = process.kill.bind(process);
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid < 0 && signal === "SIGKILL") {
			cleanupGroup = pid;
			throw denied();
		}
		return original(pid, signal);
	});
	const controller = new AbortController();
	const command = createGuardedBashOperations().exec(
		"printf ready; exec sleep 0.3",
		process.cwd(),
		{ signal: controller.signal, onData: () => controller.abort() },
	);
	await expect(command).rejects.toThrow("kill EPERM");
});
