import { forget, launch, reconcile, operate, watchSnapshots } from "../lib/kept-tmux.js";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { parseTwoArgs, parseThreeArgs } from "../lib/parse.js";
import * as registry from "../lib/registry.js";
import { formatList, stripWatchHeader } from "../lib/format.js";
import { MAX_TIMER_MS, isSchedulableDelay, wakeScheduler } from "../lib/wake-scheduler.js";

const MAX_TIMER_SECONDS = Math.floor(MAX_TIMER_MS / 1000);

async function refresh(name?: string) {
	try {
		await reconcile(name);
	} catch (error) {
		return `Cannot verify kept sessions: ${errorMessage(error)}`;
	}
	return undefined;
}

function result(text: string) {
	return { content: [{ type: "text" as const, text }], details: {} };
}

// keep_send delivers one line via tmux literal input; literal mode still lets an
// embedded newline/carriage return submit extra input to the kept process. The
// tool contract is a single line, so reject any control character.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function hasControlChars(value: string): boolean {
	return CONTROL_CHARS.test(value);
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

export default function keepExtension(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => wakeScheduler.configure(pi, ctx));
	pi.on("agent_settled", () => wakeScheduler.flush());
	pi.on("session_shutdown", () => {
		watchSnapshots.clear();
		wakeScheduler.shutdown();
	});

	pi.registerTool({
		name: "keep_watch",
		label: "Keep Watch",
		description:
			"Start a command in tmux that refreshes every N seconds. By default, changed " +
			"output is injected and triggers another agent turn; use wake=always for every " +
			"interval or wake=never for manual keep_capture only.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Short name for this watch session" },
				interval: { type: "number", description: "Refresh interval in seconds" },
				command: { type: "string", description: "Shell command to watch" },
				wake: {
					type: "string",
					enum: ["change", "always", "never"],
					description: "When output should trigger another agent turn",
				},
				message: { type: "string", description: "Instruction delivered with output" },
			},
			required: ["name", "interval", "command"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as unknown as {
				name: string;
				interval: number;
				command: string;
				wake?: "change" | "always" | "never";
				message?: string;
			};
			if (
				!Number.isFinite(params.interval) ||
				params.interval <= 0 ||
				!isSchedulableDelay(params.interval * 1000)
			) {
				return result(
					`Interval must be a positive number no larger than ${String(MAX_TIMER_SECONDS)} seconds`,
				);
			}
			const failure = await refresh(params.name);
			if (failure) return result(failure);
			const session = registry.sessionName(params.name);
			const err = registry.add({
				name: params.name,
				session,
				mode: "watch",
				command: params.command,
				interval: params.interval,
				startedAt: new Date().toISOString(),
			});
			if (err) return result(err);
			try {
				const warning = await launch(
					params.name,
					"watch -n " + String(params.interval) + " " + params.command,
				);
				const wake = params.wake ?? "change";
				if (wake !== "never") {
					scheduleWatch(params.name, params.interval, wake, params.message);
				}
				if (warning) return result(warning);
				return result(
					"Started watch: " +
						params.name +
						" (every " +
						String(params.interval) +
						"s, wake " +
						wake +
						")",
				);
			} catch (error) {
				registry.remove(params.name);
				return result(`Failed to start: ${errorMessage(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "keep_run",
		label: "Keep Run",
		description:
			"Start a long-running or interactive command in a tmux session. " +
			"Use for REPLs, dev servers, or any process that should stay alive.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Short name for this session" },
				command: { type: "string", description: "Shell command to run" },
			},
			required: ["name", "command"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { name: string; command: string };
			const failure = await refresh(params.name);
			if (failure) return result(failure);
			const session = registry.sessionName(params.name);
			const err = registry.add({
				name: params.name,
				session,
				mode: "run",
				command: params.command,
				startedAt: new Date().toISOString(),
			});
			if (err) return result(err);
			try {
				const warning = await launch(params.name, params.command);
				return result(warning ?? `Started: ${params.name}`);
			} catch (error) {
				registry.remove(params.name);
				return result(`Failed to start: ${errorMessage(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "keep_after",
		label: "Keep After",
		description:
			"After a delay, capture a kept session, inject its output with an instruction, " +
			"and trigger another agent turn.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Name of the kept session" },
				seconds: { type: "number", description: "Delay in seconds" },
				message: { type: "string", description: "Instruction delivered with the capture" },
			},
			required: ["name", "seconds", "message"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { name: string; seconds: number; message: string };
			const failure = await refresh(params.name);
			if (failure) return result(failure);
			if (
				!Number.isFinite(params.seconds) ||
				params.seconds <= 0 ||
				!isSchedulableDelay(params.seconds * 1000)
			) {
				return Promise.resolve(
					result(`Seconds must be a positive number no larger than ${String(MAX_TIMER_SECONDS)}`),
				);
			}
			if (!registry.get(params.name)) {
				return Promise.resolve(result(`Unknown kept session: ${params.name}`));
			}
			wakeScheduler.scheduleAfter(`after:${params.name}`, params.seconds * 1000, async () => ({
				source: `keep_after: ${params.name}`,
				content: `${params.message}\n\nCurrent output:\n${await captureOutput(params.name)}`,
			}));
			return Promise.resolve(
				result(`Scheduled capture of ${params.name} in ${String(params.seconds)}s`),
			);
		},
	});

	pi.registerTool({
		name: "keep_capture",
		label: "Keep Capture",
		description:
			"Capture the latest visible output from a kept tmux session. " +
			"Returns a snapshot of the current pane, not history. " +
			"For watch sessions, the watch header is stripped automatically.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Name of the kept session to capture" },
			},
			required: ["name"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { name: string };
			if (!registry.get(params.name)) {
				return result(`Unknown kept session: ${params.name}`);
			}
			try {
				const output = await captureOutput(params.name);
				return result(output || `${params.name}: pane is empty`);
			} catch (error) {
				return result(`Failed to capture: ${errorMessage(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "keep_send",
		label: "Keep Send",
		description:
			"Send a line of input to a kept tmux session. " +
			"Use for interactive REPLs where you need to type commands.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Name of the kept session" },
				text: { type: "string", description: "Text to send (Enter is appended automatically)" },
			},
			required: ["name", "text"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { name: string; text: string };
			if (!registry.get(params.name)) {
				return result(`Unknown kept session: ${params.name}`);
			}
			if (hasControlChars(params.text)) {
				return result("text must not contain control characters (send one line at a time)");
			}
			try {
				await sendLine(params.name, params.text);
				return result(`Sent to ${params.name}`);
			} catch (error) {
				return result(`Failed to send: ${errorMessage(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "keep_stop",
		label: "Keep Stop",
		description: "Stop a kept tmux session and remove it from the registry.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Name of the kept session to stop" },
			},
			required: ["name"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { name: string };
			if (!registry.get(params.name)) {
				return result(`Unknown kept session: ${params.name}`);
			}
			try {
				if (!(await stopSession(params.name)))
					return result(`Unknown kept session: ${params.name}`);
				return result(`Stopped: ${params.name}`);
			} catch (error) {
				return result(`Failed to stop: ${errorMessage(error)}`);
			}
		},
	});

	pi.registerTool({
		name: "keep_list",
		label: "Keep List",
		description: "List all active kept tmux sessions with their mode, age, and command.",
		parameters: { type: "object", properties: {} },
		async execute() {
			return result((await refresh()) ?? formatList(registry.list()));
		},
	});

	pi.registerCommand("keep", {
		description: "Manage kept tmux sessions: watch, run, capture, send, stop, list, help",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const spaceIdx = trimmed.indexOf(" ");
			const sub = spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx);
			const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1).trim();

			if (["run", "watch", "after", "list"].includes(sub)) {
				const failure = await refresh(sub === "list" ? undefined : rest.split(/\s+/)[0]);
				if (failure) {
					ctx.ui.notify(failure, "error");
					return;
				}
			}
			switch (sub) {
				case "watch":
					return cmdWatch(rest, ctx);
				case "run":
					return cmdRun(rest, ctx);
				case "after":
					cmdAfter(rest, ctx);
					return;
				case "capture":
					return cmdCapture(rest, ctx);
				case "send":
					return cmdSend(rest, ctx);
				case "stop":
					return cmdStop(rest, ctx);
				case "list":
					cmdList(ctx);
					return;
				case "":
				case "help":
					ctx.ui.notify(
						"Usage: /keep <subcommand>\n" +
							"  watch <name> <seconds> <command>\n" +
							"  run <name> <command>\n" +
							"  after <name> <seconds> <message>\n" +
							"  capture <name>\n" +
							"  send <name> <text>\n" +
							"  stop <name>\n" +
							"  list",
						"info",
					);
					return;
				default:
					ctx.ui.notify(`Unknown subcommand: ${sub}. Try /keep help`, "error");
			}
		},
	});
}

async function stopSession(name: string) {
	const kept = registry.get(name);
	await reconcile(name);
	if (!kept || registry.get(name) !== kept) return false;
	await operate(kept, "stop");
	forget(kept);
	return true;
}
async function checkedTarget(name: string) {
	const kept = registry.get(name);
	await reconcile(name);
	if (!kept || registry.get(name) !== kept) throw new Error(`Unknown kept session: ${name}`);
	return kept;
}
// Serialize complete lines, including the identity check, per registration.
// If delivery fails, do not append queued input to a possibly partial line.
const sends = new WeakMap<registry.Kept, Promise<void>>();
async function sendLine(name: string, text: string) {
	const kept = registry.get(name);
	if (!kept) throw new Error(`Unknown kept session: ${name}`);
	const previous = sends.get(kept) ?? Promise.resolve();
	const current = previous.then(async () => {
		if (registry.get(name) !== kept) throw new Error(`Session ${name} ended`);
		await operate(await checkedTarget(name), "send", text);
	});
	sends.set(kept, current);
	try {
		await current;
	} finally {
		if (sends.get(kept) === current) sends.delete(kept);
	}
}

async function captureOutput(name: string): Promise<string> {
	const kept = await checkedTarget(name);
	const output = await operate(kept, "capture");
	return kept.mode === "watch" ? stripWatchHeader(output) : output;
}

export function shouldWakeWatch(
	wake: "change" | "always" | "never",
	previous: string | undefined,
	current: string,
): boolean {
	if (wake === "never") return false;
	return wake === "always" || previous === undefined || previous !== current;
}

function scheduleWatch(
	name: string,
	interval: number,
	wake: "change" | "always",
	message?: string,
): void {
	const kept = registry.get(name);
	wakeScheduler.scheduleEvery(`watch:${name}`, interval * 1000, async () => {
		const output = await captureOutput(name);
		if (registry.get(name) !== kept) return undefined;
		const previous = watchSnapshots.get(name);
		watchSnapshots.set(name, output);
		if (!shouldWakeWatch(wake, previous, output)) return undefined;
		return {
			source: `keep_watch update: ${name}`,
			content: `${message ?? "Review this output and continue the task."}\n\nCurrent output:\n${output || "(empty pane)"}`,
		};
	});
}

async function cmdWatch(args: string, ctx: ExtensionCommandContext) {
	const parsed = parseThreeArgs(args);
	if (!parsed) {
		ctx.ui.notify("Usage: /keep watch <name> <seconds> <command>", "error");
		return;
	}
	const interval = parseInt(parsed.second, 10);
	if (isNaN(interval) || interval <= 0 || !isSchedulableDelay(interval * 1000)) {
		ctx.ui.notify(
			`Interval must be a positive number no larger than ${String(MAX_TIMER_SECONDS)} seconds`,
			"error",
		);
		return;
	}
	const session = registry.sessionName(parsed.first);
	const err = registry.add({
		name: parsed.first,
		session,
		mode: "watch",
		command: parsed.rest,
		interval,
		startedAt: new Date().toISOString(),
	});
	if (err) {
		ctx.ui.notify(err, "error");
		return;
	}
	try {
		const warning = await launch(parsed.first, "watch -n " + String(interval) + " " + parsed.rest);
		scheduleWatch(parsed.first, interval, "change");
		if (warning) {
			ctx.ui.notify(warning, "warning");
			return;
		}
		ctx.ui.notify(
			"Started watch: " + parsed.first + " (every " + String(interval) + "s, wake change)",
			"info",
		);
	} catch (error) {
		registry.remove(parsed.first);
		ctx.ui.notify(`Failed: ${errorMessage(error)}`, "error");
	}
}

async function cmdRun(args: string, ctx: ExtensionCommandContext) {
	const parsed = parseTwoArgs(args);
	if (!parsed) {
		ctx.ui.notify("Usage: /keep run <name> <command>", "error");
		return;
	}
	const session = registry.sessionName(parsed.first);
	const err = registry.add({
		name: parsed.first,
		session,
		mode: "run",
		command: parsed.rest,
		startedAt: new Date().toISOString(),
	});
	if (err) {
		ctx.ui.notify(err, "error");
		return;
	}
	try {
		const warning = await launch(parsed.first, parsed.rest);
		ctx.ui.notify(warning ?? `Started: ${parsed.first}`, warning ? "warning" : "info");
	} catch (error) {
		registry.remove(parsed.first);
		ctx.ui.notify(`Failed: ${errorMessage(error)}`, "error");
	}
}

function cmdAfter(args: string, ctx: ExtensionCommandContext): void {
	const parsed = parseThreeArgs(args);
	if (!parsed) {
		ctx.ui.notify("Usage: /keep after <name> <seconds> <message>", "error");
		return;
	}
	const seconds = Number(parsed.second);
	if (!Number.isFinite(seconds) || seconds <= 0 || !isSchedulableDelay(seconds * 1000)) {
		ctx.ui.notify(
			`Seconds must be a positive number no larger than ${String(MAX_TIMER_SECONDS)}`,
			"error",
		);
		return;
	}
	if (!registry.get(parsed.first)) {
		ctx.ui.notify(`Unknown kept session: ${parsed.first}`, "error");
		return;
	}
	wakeScheduler.scheduleAfter(`after:${parsed.first}`, seconds * 1000, async () => ({
		source: `keep_after: ${parsed.first}`,
		content: `${parsed.rest}\n\nCurrent output:\n${await captureOutput(parsed.first)}`,
	}));
	ctx.ui.notify(`Scheduled capture of ${parsed.first} in ${String(seconds)}s`, "info");
}

async function cmdCapture(args: string, ctx: ExtensionCommandContext) {
	const name = args.trim();
	if (!name) {
		ctx.ui.notify("Usage: /keep capture <name>", "error");
		return;
	}
	if (!registry.get(name)) {
		ctx.ui.notify(`Unknown kept session: ${name}`, "error");
		return;
	}
	try {
		const output = await captureOutput(name);
		ctx.ui.notify(output || `${name}: pane is empty`, "info");
	} catch (error) {
		ctx.ui.notify(`Failed: ${errorMessage(error)}`, "error");
	}
}

async function cmdSend(args: string, ctx: ExtensionCommandContext) {
	const parsed = parseTwoArgs(args);
	if (!parsed) {
		ctx.ui.notify("Usage: /keep send <name> <text>", "error");
		return;
	}
	if (!registry.get(parsed.first)) {
		ctx.ui.notify(`Unknown kept session: ${parsed.first}`, "error");
		return;
	}
	if (hasControlChars(parsed.rest)) {
		ctx.ui.notify("text must not contain control characters (send one line at a time)", "error");
		return;
	}
	try {
		await sendLine(parsed.first, parsed.rest);
		ctx.ui.notify(`Sent to ${parsed.first}`, "info");
	} catch (error) {
		ctx.ui.notify(`Failed: ${errorMessage(error)}`, "error");
	}
}

async function cmdStop(args: string, ctx: ExtensionCommandContext) {
	const name = args.trim();
	if (!name) {
		ctx.ui.notify("Usage: /keep stop <name>", "error");
		return;
	}
	if (!registry.get(name)) {
		ctx.ui.notify(`Unknown kept session: ${name}`, "error");
		return;
	}
	try {
		if (!(await stopSession(name))) {
			ctx.ui.notify(`Unknown kept session: ${name}`, "error");
			return;
		}
		ctx.ui.notify(`Stopped: ${name}`, "info");
	} catch (error) {
		ctx.ui.notify(`Failed: ${errorMessage(error)}`, "error");
	}
}

function cmdList(ctx: ExtensionCommandContext) {
	ctx.ui.notify(formatList(registry.list()), "info");
}
