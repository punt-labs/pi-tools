import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BiffPanel } from "../lib/biff-panel.js";
import biffBridge from "../extensions/biff-bridge.js";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "bridge-wake-"));
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	rmSync(home, { recursive: true, force: true });
});

function start(session = "one", roster?: (signal: AbortSignal) => Promise<string>) {
	const signals = new Map<string, (input: unknown) => void>();
	const reports: unknown[] = [];
	const footer = vi.fn();
	const notify = vi.fn();
	const enqueue = vi.fn();
	const cancel = vi.fn();
	const bus = {
		on: (name: string, handler: (input: unknown) => void) => {
			signals.set(name, handler);
			return () => {
				signals.delete(name);
			};
		},
		emit: (name: string, input: unknown) => {
			expect(name).toBe("punt-panel:biff");
			reports.push(input);
		},
	};
	const panel = new BiffPanel(home, session, bus, { notify, footer, enqueue, cancel, roster });
	const status = (unread: number) =>
		panel.update(
			{ user: "alex", tty: "dev", unread, wall: "private wall" },
			true,
			"full footer",
			false,
		);
	return { panel, reports, signals, footer, notify, enqueue, cancel, status };
}

it("counts presence only for an active panel, never exposing the roster", async () => {
	const roster = vi
		.fn()
		.mockResolvedValueOnce(
			JSON.stringify([
				{ user: "alex", tty: "dev", plan: "private plan" },
				{ user: "bob", tty: "ops" },
			]),
		)
		.mockResolvedValueOnce("bad reply");
	const f = start("one", roster);
	f.status(0);
	expect(roster).not.toHaveBeenCalled();
	const shown = f.signals.get("punt-panel:biff:shown");
	shown?.(f.reports.at(-1));
	await vi.advanceTimersByTimeAsync(0);
	expect(f.reports.at(-1)).toMatchObject({ online: { count: 2, at: Date.now() } });
	expect(JSON.stringify(f.reports)).not.toMatch(/private plan|bob/);
	shown?.(f.reports.at(-1));
	f.status(0);
	expect(roster).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(60000);
	f.status(0);
	await vi.advanceTimersByTimeAsync(0);
	expect(f.reports.at(-1)).not.toHaveProperty("online");
	f.panel.stop();
});
it("restarts an aborted presence check immediately when shown again", async () => {
	const roster = vi
		.fn()
		.mockResolvedValueOnce("[]")
		.mockResolvedValueOnce('[{"user":"alex","tty":"one"}]');
	const f = start("one", roster);
	f.status(0);
	const facts = f.reports[0];
	const show = f.signals.get("punt-panel:biff:shown");
	show?.(facts);
	f.signals.get("punt-panel:biff:hidden")?.(facts);
	show?.(facts);
	await vi.advanceTimersByTimeAsync(0);
	expect(roster).toHaveBeenCalledTimes(2);
	expect(f.reports.at(-1)).toMatchObject({ online: { count: 1 } });
	f.panel.stop();
});
it("aborts the roster read at shutdown and rejects late data", async () => {
	let signal: AbortSignal | undefined;
	const f = start("two", (s) => {
		signal = s;
		return Promise.resolve("[]");
	});
	f.status(0);
	f.signals.get("punt-panel:biff:shown")?.(f.reports.at(-1));
	f.panel.stop();
	expect(signal?.aborted).toBe(true);
	await vi.advanceTimersByTimeAsync(0);
	expect(f.reports).toHaveLength(1);
});

it("cancels a queued turn when another client empties the mailbox", () => {
	const f = start();
	f.status(0);
	f.panel.command("wake-on");
	f.status(1);
	expect(f.enqueue).toHaveBeenCalledOnce();
	f.cancel.mockClear();
	f.status(0);
	expect(f.cancel).toHaveBeenCalledOnce();
});
it("failed reads never rearm an unchanged inbox", () => {
	const f = start();
	f.status(0);
	f.panel.command("wake-on");
	f.status(1);
	f.cancel.mockClear();
	for (const failure of [
		"A talk session is active.",
		"biff REPL not running: stopped",
		"Unexpected response",
	]) {
		f.panel.read(failure);
		f.status(1);
	}
	expect(f.cancel).not.toHaveBeenCalled();
	expect(f.enqueue).toHaveBeenCalledOnce();
});
it("a failed poll clears stale status until a new observation", () => {
	const f = start();
	f.status(3);
	f.panel.unavailable();
	f.reports.length = 0;
	f.signals.get("punt-panel:ready")?.({ session: "one" });
	f.signals.get("punt-panel:biff:refresh")?.({ session: "one" });
	expect(f.reports).toHaveLength(2);
	expect(f.reports.at(-1)).toEqual({ session: "one", connected: true, unavailable: true });
	expect(f.footer).toHaveBeenLastCalledWith("Biff unavailable");
	f.status(1);
	expect(f.reports.at(-1)).toMatchObject({ mailbox: { count: 1 } });
});
it("honors explicit enable while saving is retried, with no duplicate on recovery", async () => {
	const f = start();
	f.status(0);
	writeFileSync(join(home, "biff-wake"), "blocked");
	f.panel.command("wake-on");
	f.status(1);
	expect(f.enqueue).toHaveBeenCalledOnce();
	rmSync(join(home, "biff-wake"));
	await vi.advanceTimersByTimeAsync(500);
	f.status(1);
	expect(f.enqueue).toHaveBeenCalledOnce();
});

it("registers an explicit user command with the real bridge", () => {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	biffBridge({ on: vi.fn(), registerTool: vi.fn(), registerCommand } as unknown as ExtensionAPI);
	const names = registerCommand.mock.calls.map(([name]) => name);
	expect(names).toEqual(
		expect.arrayContaining([
			"biff:who",
			"biff:read",
			"biff:write",
			"biff:plan",
			"biff:finger",
			"biff:status",
			"biff:last",
			"biff:wall",
			"biff:mesg",
			"biff:tty",
			"biff:timestamps",
			"biff:talk",
			"biff:talk-read",
			"biff:talk-send",
			"biff:talk-end",
			"biff:wake",
			"biff:wake-on",
			"biff:wake-off",
		]),
	);
	expect(names.every((name) => name.startsWith("biff:"))).toBe(true);
	expect(new Set(names).size).toBe(names.length);
});
it("never starts a turn by default and only wakes on fresh unread increases after opt-in", () => {
	const f = start();
	f.status(2);
	f.status(3);
	expect(f.enqueue).not.toHaveBeenCalled();
	f.panel.command("wake");
	f.status(3);
	expect(f.enqueue).not.toHaveBeenCalled();
	f.status(4);
	f.status(4);
	expect(f.enqueue).toHaveBeenCalledTimes(1);
	expect(f.panel.read("▶  4 new messages\n  FROM DATE MESSAGE")).toBe(true);
	f.status(1);
	expect(f.enqueue).toHaveBeenCalledTimes(2);
	f.panel.command("wake-off");
	expect(f.cancel).toHaveBeenCalled();
	f.status(2);
	expect(f.enqueue).toHaveBeenCalledTimes(2);
	expect(start().panel.enabled).toBe(false);
});
it("restores per conversation without replaying existing unread mail", () => {
	const f = start();
	f.panel.command("wake-on");
	f.panel.stop();
	const g = start();
	expect(g.panel.enabled).toBe(true);
	expect(start("other").panel.enabled).toBe(false);
	g.status(4);
	expect(g.enqueue).not.toHaveBeenCalled();
	g.status(5);
	expect(g.enqueue).toHaveBeenCalledOnce();
	g.panel.command("wake");
	expect(start().panel.enabled).toBe(false);
});
it("cancels immediately on save failure and retries without losing the choice", () => {
	const f = start();
	f.panel.command("wake-on");
	const elsewhere = home + "-saved";
	renameSync(home, elsewhere);
	writeFileSync(home, "blocked");
	try {
		f.panel.command("wake-off");
		expect(f.panel.enabled).toBe(false);
		expect(f.notify.mock.calls.flat().join(" ")).toMatch(/restart/i);
	} finally {
		rmSync(home);
		renameSync(elsewhere, home);
	}
	vi.advanceTimersByTime(500);
	expect(start().panel.enabled).toBe(false);
});
it("publishes only session facts, releases the footer and never sends wall text", () => {
	const f = start();
	f.status(0);
	const first = f.reports.at(-1);
	expect(first).toEqual({
		session: "one",
		connected: true,
		wake: "off",
		mailbox: { user: "alex", tty: "dev", repo: "", count: 0, isTaking: true },
	});
	f.signals.get("punt-panel:biff:shown")?.(first);
	expect(f.footer).toHaveBeenLastCalledWith(undefined);
	f.panel.command("wake");
	expect(f.reports.at(-1)).toMatchObject({ wake: "on" });
	f.signals.get("punt-panel:biff:shown")?.(first);
	expect(f.footer).toHaveBeenLastCalledWith("full footer");
	f.signals.get("punt-panel:biff:refresh")?.({ session: "one" });
	f.status(0);
	expect(f.reports).toHaveLength(3);
	f.panel.stop();
	expect(f.signals.size).toBe(0);
});
