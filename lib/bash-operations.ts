import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { DEFAULT_COMMAND_TIMEOUT_S, KILL_GRACE_S } from "./bash-guard.js";

/** Largest duration supported by Node's timer API without overflow. */
export const MAX_COMMAND_TIMEOUT_S = 2_147_483_647 / 1000;

function validateTimeout(seconds: number): void {
	if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_COMMAND_TIMEOUT_S) {
		throw new Error(`Invalid timeout: ${String(seconds)}`);
	}
}

/**
 * Supervise each command in its own POSIX process group. The deadline sends
 * SIGTERM, then SIGKILL after ten seconds if group members are still running.
 * Normal command exit kills background members; deadline exits retain TERM grace.
 * This does not contain processes that deliberately create another session.
 */
export function createGuardedBashOperations(
	timeoutSeconds = DEFAULT_COMMAND_TIMEOUT_S,
	shellConfig: { shell: string; args: readonly string[] } = { shell: "bash", args: ["-c"] },
): BashOperations {
	validateTimeout(timeoutSeconds);
	return {
		async exec(command, cwd, { onData, signal, timeout, env }) {
			if (process.platform === "win32") {
				throw new Error("The bash guard requires POSIX process groups (Linux or macOS).");
			}
			if (timeout !== undefined) validateTimeout(timeout);
			if (signal?.aborted) throw new Error("aborted");
			const perCallTimeout = timeout !== undefined && timeout < timeoutSeconds;
			const limit = Math.min(timeout ?? timeoutSeconds, timeoutSeconds);
			return new Promise((resolve, reject) => {
				const child = spawn(shellConfig.shell, [...shellConfig.args, command], {
					cwd,
					env,
					detached: true,
					stdio: ["ignore", "pipe", "pipe"],
				});
				let settled = false;
				let timedOut = false;
				let forced = false;
				let killSent = false;
				let groupGone = false;
				let leaderExited = false;
				let exitCode: number | null = null;
				let escalation: ReturnType<typeof setTimeout> | undefined;
				let drain: ReturnType<typeof setTimeout> | undefined;
				let groupCheck: ReturnType<typeof setTimeout> | undefined;

				let checking = false;
				let closed = false;
				let graceExpired = false;
				const inspect = (done: (live: boolean, failure?: unknown) => void): void => {
					if (checking || settled) return;
					checking = true;
					clearTimeout(groupCheck);
					let completed = false;
					let watchdog: ReturnType<typeof setTimeout> | undefined;
					const complete = (failure: unknown, states = ""): void => {
						if (completed) return;
						completed = true;
						clearTimeout(watchdog);
						checking = false;
						if (settled) return;
						const live = states.split("\n").some((line) => {
							const [group, state] = line.trim().split(/\s+/);
							return group === String(child.pid) && !!state && !state.startsWith("Z");
						});
						done(Boolean(failure) || live, failure);
					};
					try {
						const probe = execFile(
							existsSync("/bin/ps") ? "/bin/ps" : "/run/current-system/sw/bin/ps",
							["-A", "-o", "pgid=", "-o", "stat="],
							{ encoding: "utf8", timeout: 1000, killSignal: "SIGKILL" },
							complete,
						);
						// A pipe inherited by a descendant can delay the callback even after ps exits.
						watchdog = setTimeout(() => {
							try {
								probe.kill("SIGKILL");
								probe.stdout?.destroy();
								probe.stderr?.destroy();
							} catch (error) {
								complete(error);
								return;
							}
							complete(new Error("ps timed out"));
						}, 1000);
					} catch (error) {
						complete(error);
					}
				};

				const killGroup = (terminationSignal: NodeJS.Signals): Error | undefined => {
					if (child.pid === undefined || groupGone) return;
					try {
						// detached:true gives this child its own process group. Never
						// signal our inherited group or fall back to the parent PID.
						process.kill(-child.pid, terminationSignal);
						if (terminationSignal === "SIGKILL") killSent = true;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") return error as Error;
						groupGone = true;
					}
				};
				const finish = (error?: Error): void => {
					if (settled) return;
					settled = true;
					clearTimeout(deadline);
					clearTimeout(escalation);
					clearTimeout(drain);
					clearTimeout(groupCheck);
					signal?.removeEventListener("abort", onAbort);
					child.stdout.destroy();
					child.stderr.destroy();
					if (error) reject(error);
					else if (signal?.aborted) reject(new Error("aborted"));
					else if (timedOut && perCallTimeout) reject(new Error(`timeout:${String(timeout)}`));
					else resolve({ exitCode: timedOut ? (forced ? 137 : 124) : exitCode });
				};
				const drainOutput = (error?: Error): void => {
					if (error || closed) finish(error);
					else drain ??= setTimeout(() => finish(), 100);
				};
				const killSurvivors = (): void => {
					const error = killGroup("SIGKILL");
					if (graceExpired) forced = killSent;
					if (error && "code" in error && error.code === "EPERM") {
						// macOS can deny signalling a group whose last member just exited.
						// Discard the error only when a fresh probe proves no survivors.
						inspect((live) => drainOutput(live ? error : undefined));
					} else drainOutput(error);
				};
				const waitForGroup = (): void => {
					const afterGrace = graceExpired;
					inspect((live, failure) => {
						if (!afterGrace && graceExpired) {
							waitForGroup();
						} else if (failure) {
							killGroup("SIGKILL");
							finish(
								new Error("Cannot inspect the timed-out Bash group; POSIX ps is required.", {
									cause: failure,
								}),
							);
						} else if (!live) drainOutput();
						else if (graceExpired) killSurvivors();
						else groupCheck = setTimeout(waitForGroup, 50);
					});
				};
				const onAbort = (): void => {
					// Exit already owns the survivor check or output drain. finish()
					// observes the abort without signalling the same group twice.
					if (leaderExited && killSent) return;
					const error = killGroup("SIGKILL");
					if (error) finish(error);
					else if (leaderExited) finish();
				};
				const onDataChunk = (data: Buffer): void => {
					if (settled) return;
					try {
						onData(data);
					} catch (error) {
						killGroup("SIGKILL");
						finish(error as Error);
					}
				};
				child.stdout.on("data", onDataChunk);
				child.stderr.on("data", onDataChunk);
				child.once("error", (error) => {
					finish(
						new Error(`Cannot start bash in ${cwd}: ${error.message}. Bash must be on PATH.`, {
							cause: error,
						}),
					);
				});
				child.once("exit", (code, terminationSignal) => {
					if (settled) return;
					leaderExited = true;
					exitCode =
						code ?? (terminationSignal ? 128 + constants.signals[terminationSignal] : null);
					clearTimeout(deadline);
					if (groupGone) {
						clearTimeout(escalation);
						drainOutput();
						return;
					}
					if (timedOut && !forced) {
						waitForGroup();
						return;
					}
					clearTimeout(escalation);
					// A failed inspection cannot rule out survivors. Retry the signal
					// and preserve a real permission error even if the pipes close first.
					if (killSent)
						inspect((live, failure) => {
							if (failure) drainOutput(killGroup("SIGKILL"));
							else if (live) killSurvivors();
							else drainOutput();
						});
					else drainOutput(killGroup("SIGKILL"));
				});
				child.once("close", () => {
					closed = true;
					if (!checking && !groupCheck) finish();
				});
				const deadline = setTimeout(() => {
					timedOut = true;
					const error = killGroup("SIGTERM");
					if (error) {
						finish(error);
						return;
					}
					escalation = setTimeout(() => {
						graceExpired = true;
						if (leaderExited) waitForGroup();
						else {
							const killError = killGroup("SIGKILL");
							forced = killSent;
							if (killError) finish(killError);
						}
					}, KILL_GRACE_S * 1000);
				}, limit * 1000);
				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) onAbort();
			});
		},
	};
}
