import { afterEach, expect, it, vi } from "vitest";
import { createGuardedBashOperations } from "../lib/bash-operations.js";

afterEach(() => {
	vi.restoreAllMocks();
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
});

it("reports a surviving group member even after the first group signal succeeded", async () => {
	const original = process.kill.bind(process);
	let first = true;
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid < 0 && signal === "SIGKILL") {
			if (!first) throw denied();
			first = false;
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
});

it("reports a real permission error while the leader is live", async () => {
	const original = process.kill.bind(process);
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		if (pid < 0 && signal === "SIGKILL") throw denied();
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
