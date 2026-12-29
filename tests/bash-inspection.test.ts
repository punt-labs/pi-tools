import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGuardedBashOperations } from "../lib/bash-operations.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", () => mocks);

type Probe = (error: Error | null, stdout: string) => void;
const pid = 56789;
const group = String(pid);
function start(controller?: AbortController) {
	const signalGroup = vi.spyOn(process, "kill").mockReturnValue(true);
	const child = Object.assign(new EventEmitter(), {
		pid,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
	});
	const probes: Probe[] = [];
	const kill = vi.fn();
	mocks.spawn.mockReturnValue(child);
	mocks.execFile.mockImplementation(
		(_file: string, _args: string[], _options: object, callback: Probe) => {
			probes.push(callback);
			return { kill };
		},
	);
	const result = createGuardedBashOperations(1).exec("fixture", process.cwd(), {
		onData: () => undefined,
		signal: controller?.signal,
	});
	function exit(close = true) {
		child.emit("exit", null, "SIGTERM");
		if (close) child.emit("close");
	}
	return { result, probes, kill, exit, signalGroup };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
	vi.useRealTimers();
});

it.each(["drain", "inspection"])(
	"late abort during %s does not repeat a successful kill",
	async (phase) => {
		const controller = new AbortController();
		const { result, exit, probes, signalGroup } = start(controller);
		if (phase === "inspection") vi.advanceTimersByTime(11000);
		exit(false);
		const count = signalGroup.mock.calls.length;
		expect(signalGroup).toHaveBeenLastCalledWith(-pid, "SIGKILL");
		signalGroup.mockImplementationOnce(() => {
			throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
		});
		controller.abort();
		if (phase === "inspection") probes[0](null, "");
		vi.advanceTimersByTime(100);
		await expect(result).rejects.toThrow("aborted");
		expect(signalGroup).toHaveBeenCalledTimes(count);
	},
);

it("bounds a stalled probe and ignores a late callback after cleanup", async () => {
	const { result, exit, probes, kill, signalGroup } = start();
	vi.advanceTimersByTime(1000);
	exit();
	vi.advanceTimersByTime(1100);
	expect(kill).toHaveBeenCalledWith("SIGKILL");
	await expect(result).rejects.toThrow("Cannot inspect");
	expect(signalGroup).toHaveBeenLastCalledWith(-pid, "SIGKILL");
	probes[0](null, `${group} S`);
	expect(vi.getTimerCount()).toBe(0);
});

it("does not trust an empty process listing over a running leader at escalation", async () => {
	const { result, exit, probes, signalGroup } = start();
	vi.advanceTimersByTime(11000);
	probes[0]?.(null, "");
	expect(signalGroup).toHaveBeenLastCalledWith(-pid, "SIGKILL");
	exit();
	probes.at(-1)?.(null, "");
	await expect(result).resolves.toEqual({ exitCode: 137 });
});

it("rechecks a stale positive sample that crossed the grace deadline", async () => {
	const { result, exit, probes, signalGroup } = start();
	vi.advanceTimersByTime(10950);
	exit();
	vi.advanceTimersByTime(50);
	probes[0](null, `${group} S`);
	expect(probes).toHaveLength(2);
	probes[1](null, `\n${group}\n${group} Z\n`);
	await expect(result).resolves.toEqual({ exitCode: 124 });
	expect(signalGroup).toHaveBeenCalledOnce();
});

it.each([false, true])(
	"handles delayed inspection errors after close (permission denied: %s)",
	async (denied) => {
		const controller = new AbortController();
		const { result, exit, probes, signalGroup } = start(controller);
		controller.abort();
		exit();
		if (denied)
			signalGroup.mockImplementationOnce(() => {
				throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
			});
		probes[0](new Error("ps failed"), "");
		await expect(result).rejects.toThrow(denied ? "kill EPERM" : "aborted");
		expect(signalGroup).toHaveBeenCalledTimes(2);
	},
);
