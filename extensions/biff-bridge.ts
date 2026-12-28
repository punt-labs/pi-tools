import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { registerOperation } from "../lib/biff-commands.js";
import { BiffPanel } from "../lib/biff-panel.js";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { capturePane, sendAndWait } from "../lib/tmux-wait.js";
import { biffLine, checkToken, flattenText } from "../lib/biff-args.js";
import { findBiffCwd, hasBiffConfig } from "../lib/biff-config.js";
import { createOwnedSession, endSession } from "../lib/biff-session.js";
import { formatBiffStatus, parseBiffStatus, type StatusStyle } from "../lib/biff-status.js";
import { isTalkHangup } from "../lib/biff-talk.js";
import { wakeScheduler } from "../lib/wake-scheduler.js";

const exec = promisify(execFile);

const KEEP_SESSION = `keep-biff-bridge-${String(process.pid)}`;
const BIFF_TTY = `pi-${String(process.pid)}`;
const BIFF_PROMPT = /▶\s*$/;
const POLL_INTERVAL_MS = 15_000;
// Where the biff REPL starts, which decides the relay config it reads
// (lib/biff-config.ts):
//   1. BIFF_CWD, when set (explicit choice);
//   2. else the nearest enclosing git repository root with a .punt-labs/biff
//      config (this repo, or a workspace repo like ~/Coding/punt-labs);
//   3. else Pi's working directory, and the user is warned that biff will use
//      its public demo relay instead of the team's.
function biffCwdFromEnv(): string | undefined {
	const value = process.env.BIFF_CWD?.trim() ?? "";
	return value === "" ? undefined : value; // empty = unset
}

const BIFF_CWD = biffCwdFromEnv() ?? findBiffCwd(process.cwd());

// Whether biff will fall back to its public demo relay: no config where it
// starts (an explicit BIFF_CWD is checked too, since it may point at an
// unconfigured directory), and no BIFF_RELAY_URL override in the environment.
const ON_DEMO_RELAY =
	!(BIFF_CWD !== undefined && hasBiffConfig(BIFF_CWD)) &&
	(process.env.BIFF_RELAY_URL?.trim() ?? "") === "";
const STARTUP_TIMEOUT_MS = 15_000;
const SHUTDOWN_WAIT_MS = 5_000;

let pollTimer: ReturnType<typeof setInterval> | undefined;
let lastUnreadNotified = 0;
// `status` doesn't report it, so track `biff mesg` from the bridge's own tool.
let mesgOn = true;
// Bumped on every session_shutdown. A poll captures the generation before it
// awaits `status`; if it changes while awaiting, the session has ended and the
// poll must not enqueue a wake or touch the UI of a replacement session.
let sessionGeneration = 0;
let queuedCommands = 0;
let commandTail: Promise<void> = Promise.resolve();
let talkMode: "idle" | "waiting" | "connected" = "idle";
let talkSnapshot = "";

async function tmux(...args: string[]) {
	return exec("tmux", args);
}

async function tmuxSessionExists(): Promise<boolean> {
	try {
		await tmux("has-session", "-t", KEEP_SESSION);
		return true;
	} catch {
		return false;
	}
}

async function restartOwnedRepl(): Promise<void> {
	// Serialize the whole teardown+rebuild against every other biff command so the
	// unread poller can never issue `status` into a dying or half-started REPL.
	await enqueueCommand(async () => {
		if (await tmuxSessionExists()) {
			await tmux("send-keys", "-t", KEEP_SESSION, "-l", "exit");
			await tmux("send-keys", "-t", KEEP_SESSION, "Enter");
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline && (await tmuxSessionExists())) {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			if (await tmuxSessionExists()) await tmux("kill-session", "-t", KEEP_SESSION);
		}
		// Reattaches to the session we already own (ownedSessionId is kept).
		const startupError = await ensureBiffRepl();
		if (startupError) throw new Error(startupError);
	});
}

// The bridge owns its Biff session: created fresh at startup (lib/biff-session),
// attached by its stable id, and ended at shutdown. Using the id rather than
// the `pi-<pid>` name keeps reattach and shutdown working after `biff_tty`
// renames the session. A bare `biff` would instead attach to the repository's
// default session, shared with anyone else running biff in that repository.
let ownedSessionId = "";
// Set when the repository's default session couldn't be put back; shown once.
let sessionWarning: string | undefined;

// Serialises session ownership with shutdown, so a startup that is still
// creating the session can't leave one behind after shutdown has run.
let lifecycle: Promise<void> = Promise.resolve();
let shuttingDown = false;
// A function, not a direct read, because the flag changes while startup awaits
// the relay; reading it through a call keeps that visible to the type checker.
function isShuttingDown(): boolean {
	return shuttingDown;
}

function biffOpts(): { cwd: string | undefined } {
	return { cwd: BIFF_CWD };
}

// Clears the id only once biff has ended the session, so a failure (relay
// down) keeps it for a later retry instead of losing the only handle on a
// session that may since have been renamed.
async function endOwnedSession(): Promise<void> {
	const id = ownedSessionId;
	if (!id) return;
	await endSession(biffOpts(), id);
	if (ownedSessionId === id) ownedSessionId = "";
}

// Start the REPL attached to the owned session, creating the session first if
// the bridge doesn't own one yet. The relay round trips happen before the
// prompt wait starts, so a slow relay can't eat into the REPL's startup time.
async function ensureBiffRepl(): Promise<string | null> {
	if (await tmuxSessionExists()) return null;
	if (isShuttingDown()) return "the Pi session is shutting down";
	try {
		if (!ownedSessionId) {
			const owned = await createOwnedSession(biffOpts(), BIFF_TTY);
			ownedSessionId = owned.id;
			sessionWarning = owned.warning;
		}
		if (isShuttingDown()) {
			await endOwnedSession();
			return "the Pi session is shutting down";
		}
		// biff's stderr goes to a log file as well as the pane, so if it exits
		// (the tmux session then disappears) its own error can still be reported.
		// The session ends when biff exits, so a dead REPL is never mistaken for a
		// live one and the next command starts a fresh one.
		const cwdArgs = BIFF_CWD ? ["-c", BIFF_CWD] : [];
		// Paths and the id go in as arguments ($1, $2), not into the script, so
		// no quoting is needed. Closing stderr and waiting for tee means the log
		// is complete by the time bash, and with it the tmux session, has gone.
		const script =
			'exec 2> >(tee "$1" >&2); tee_pid=$!; biff --session "$2"; status=$?; ' +
			"exec 2>&-; wait $tee_pid; exit $status";
		const log = await startupLogPath();
		await rm(log, { force: true });
		// Shutdown may have started during those awaits; don't launch a REPL
		// that nothing would then stop.
		if (isShuttingDown()) return "the Pi session is shutting down";
		await tmux(
			"new-session",
			"-d",
			"-s",
			KEEP_SESSION,
			...cwdArgs,
			"bash",
			"-c",
			script,
			"biff-bridge",
			log,
			ownedSessionId,
		);
		const deadline = Date.now() + STARTUP_TIMEOUT_MS;
		while (Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 300));
			if (!(await tmuxSessionExists())) {
				return "biff exited: " + (await startupError());
			}
			const pane = await capturePane(KEEP_SESSION).catch(() => "");
			if (BIFF_PROMPT.test(pane)) return null;
		}
		await tmux("kill-session", "-t", KEEP_SESSION).catch(() => undefined);
		return `biff REPL did not show prompt within ${String(STARTUP_TIMEOUT_MS / 1000)}s`;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

// The startup log lives in a private directory (mkdtemp, mode 0700), so no
// other local user can plant a symlink at its path for tee to follow.
// One promise, assigned synchronously, so overlapping starts share a single
// directory rather than each creating one and overwriting the other's path.
let startupLogDir: Promise<string> | undefined;
async function startupLogPath(): Promise<string> {
	startupLogDir ??= mkdtemp(join(tmpdir(), "biff-bridge-"));
	return join(await startupLogDir, "startup.log");
}
async function removeStartupLog(): Promise<void> {
	const dir = startupLogDir;
	startupLogDir = undefined;
	if (dir) await rm(await dir, { recursive: true, force: true }).catch(() => undefined);
}

async function startupError(): Promise<string> {
	const text = startupLogDir ? await readFile(await startupLogPath(), "utf8").catch(() => "") : "";
	return lastLines(text) || "no error output";
}

function lastLines(text: string): string {
	return text.trim().split("\n").slice(-3).join(" / ");
}

function enqueueCommand<T>(operation: () => Promise<T>): Promise<T> {
	queuedCommands += 1;
	const run = commandTail.then(operation, operation);
	commandTail = run.then(
		() => undefined,
		() => undefined,
	);
	return run.finally(() => {
		queuedCommands -= 1;
	});
}

async function runBiffCommand(cmd: string): Promise<string> {
	return enqueueCommand(async () => {
		const err = await ensureBiffRepl();
		if (err) return "biff REPL not running: " + err;
		return sendAndWait(KEEP_SESSION, cmd, BIFF_PROMPT);
	});
}

async function biffCommand(cmd: string): Promise<string> {
	if (talkMode !== "idle") {
		return "A talk session is active. Use biff_talk_send, biff_talk_read, or biff_talk_end.";
	}
	return runBiffCommand(cmd);
}

function result(text: string) {
	return { content: [{ type: "text" as const, text }], details: {} };
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

// Model-controlled strings reach the biff REPL as one tmux literal line, and the
// REPL tokenises most commands with Python shlex. So identifiers must be single
// plain tokens, and free text is flattened to one line and passed as a single
// shlex-quoted argument (lib/biff-args.ts). Unquoted, an apostrophe ("Jim's")
// made biff reply "Parse error: No closing quotation", and a newline was
// rejected outright.
function textArg(value: string, field: string): { text: string } | { error: string } {
	const flat = flattenText(value);
	if ("error" in flat) return { error: `${field} ${flat.error}.` };
	if (!flat.text) return { error: `${field} must not be empty.` };
	return flat;
}

function paneDelta(before: string, after: string): string {
	let shared = 0;
	const limit = Math.min(before.length, after.length);
	while (shared < limit && before[shared] === after[shared]) shared += 1;
	return after.slice(shared).trim();
}

function updateTalkMode(text: string): void {
	if (text.includes("Connected to ")) talkMode = "connected";
	if (isTalkHangup(text)) {
		talkMode = "idle";
	}
}

async function readTalkDelta(timeoutMs: number): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	do {
		const pane = await capturePane(KEEP_SESSION);
		const delta = paneDelta(talkSnapshot, pane);
		if (delta) {
			talkSnapshot = pane;
			updateTalkMode(delta);
			return delta;
		}
		if (timeoutMs === 0) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	} while (Date.now() < deadline);
	return "No new talk activity.";
}

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

interface TalkEventResult {
	delta: string;
	// The exact pane observed when the event fired. Using it as the talk baseline
	// avoids a race where a peer's first line arrives between event detection and a
	// later capture, which would fold that line into the baseline and lose it.
	pane: string;
}

async function sendAndWaitForTalkEvent(
	command: string,
	events: string[],
): Promise<TalkEventResult> {
	return enqueueCommand(async () => {
		const err = await ensureBiffRepl();
		if (err) return { delta: "biff REPL not running: " + err, pane: "" };
		const before = await capturePane(KEEP_SESSION);
		const counts = events.map((event) => occurrences(before, event));
		await tmux("send-keys", "-t", KEEP_SESSION, "-l", command);
		await tmux("send-keys", "-t", KEEP_SESSION, "Enter");
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			const pane = await capturePane(KEEP_SESSION);
			if (events.some((event, index) => occurrences(pane, event) > counts[index])) {
				return { delta: paneDelta(before, pane), pane };
			}
		}
		throw new Error("biff talk event did not arrive within 10s");
	});
}

// Returns the pane captured at send completion so the caller can use it as the
// talk baseline without a second capture that could race incoming peer output.
async function sendTalkLine(message: string): Promise<string> {
	return enqueueCommand(async () => {
		const before = await capturePane(KEEP_SESSION);
		const prior = occurrences(before, message);
		await tmux("send-keys", "-t", KEEP_SESSION, "-l", message);
		await tmux("send-keys", "-t", KEEP_SESSION, "Enter");
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			const pane = await capturePane(KEEP_SESSION);
			if (occurrences(pane, message) <= prior) continue;
			const afterMessage = pane.slice(pane.lastIndexOf(message) + message.length);
			if (BIFF_PROMPT.test(afterMessage)) return pane;
		}
		throw new Error("biff talk send did not complete within 10s");
	});
}

// How long the reaper keeps trying: longer than a worst-case startup (60 s
// lock wait plus several 10-20 s biff calls), so a session created late is
// still ended.
const REAPER_WINDOW_S = 300;
const REAPER_INTERVAL_S = 15;

// The pending reaper, while Pi is still running. Cancelled once the session
// has really been ended in-process, or when a new session starts, so it can
// never end a later session that reuses this process's name.
let reaper: ChildProcess | undefined;

function cancelReaper(): void {
	reaper?.kill();
	reaper = undefined;
}

// A reaper left by an earlier Pi with this same process id (ids get reused)
// targets this process's names, and would end this bridge's session. Stop it
// before starting: this startup ends any leftover `pi-<pid>` session itself,
// which is all that reaper was for. Matched on its command line, which
// carries the tmux name (unique to this pid) right after the window and
// interval arguments.
async function cancelStaleReapers(): Promise<void> {
	const pattern = `biff-bridge-reaper [0-9]+ [0-9]+ ${KEEP_SESSION} `;
	await exec("pkill", ["-f", pattern]).catch(() => undefined);
}

// Detached, so it outlives Pi. Every REAPER_INTERVAL_S for REAPER_WINDOW_S it
// kills the tmux REPL and tries to end the session. Retrying covers a session
// created after Pi exits (a still-running `biff session new`) and a relay
// that's briefly down.
//
// With the session's id it stops once that session is ended. With only the
// `pi-<pid>` name (startup hadn't created it yet), ending some session by
// that name proves nothing: it may be an older leftover. So it keeps going
// for the whole window, ending whatever live session holds the name.
function spawnShutdownReaper(): void {
	const script =
		'end=$(( $(date +%s) + $1 )); while [ "$(date +%s)" -lt "$end" ]; do ' +
		'sleep "$2"; tmux kill-session -t "$3" 2>/dev/null; ' +
		'biff session end "$4" >/dev/null 2>&1 && [ "$5" = id ] && exit 0; done';
	const ref = ownedSessionId || BIFF_TTY;
	const child = spawn(
		"sh",
		[
			"-c",
			script,
			"biff-bridge-reaper",
			String(REAPER_WINDOW_S),
			String(REAPER_INTERVAL_S),
			KEEP_SESSION,
			ref,
			ownedSessionId ? "id" : "name",
		],
		{ cwd: BIFF_CWD, detached: true, stdio: "ignore" },
	);
	child.unref();
	reaper = child;
}

let panel: BiffPanel | undefined;

export default function biffBridgeExtension(pi: ExtensionAPI) {
	for (const action of ["wake", "wake-on", "wake-off"]) {
		pi.registerCommand(`biff:${action}`, {
			description: `Biff inbox ${action}. Automatic turns can be billed.`,
			handler(input, ctx) {
				if (input.trim()) ctx.ui.notify(`Usage: /biff:${action}`, "warning");
				else panel?.command(action);
				return Promise.resolve();
			},
		});
	}
	pi.on("agent_settled", () => wakeScheduler.flush());
	pi.on("session_start", async (_event, ctx) => {
		wakeScheduler.configure(pi, ctx);
		panel?.stop();
		panel = new BiffPanel(
			process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
			ctx.sessionManager.getSessionId(),
			pi.events,
			{
				roster: async (signal) => {
					if (!ownedSessionId) throw new Error("Biff session unavailable");
					const { stdout } = await exec("biff", ["--json", "--session", ownedSessionId, "who"], {
						cwd: BIFF_CWD,
						signal,
						timeout: 15000,
						maxBuffer: 2 * 1024 * 1024,
					});
					return stdout;
				},
				notify: (text) => ctx.ui.notify(text, "info"),
				footer: (text) => ctx.ui.setStatus("biff", text),
				cancel: () => {
					wakeScheduler.cancel("biff:inbox");
				},
				enqueue: (count) =>
					wakeScheduler.enqueue("biff:inbox", {
						source: "Biff inbox update",
						content: `You have ${String(count)} unread Biff message(s). Call biff_read to retrieve them and continue the conversation or task.`,
					}),
			},
		);
		// Sample the generation before any await so a session_shutdown during
		// startup (which increments it) invalidates this session's poll timer
		// rather than the timer inheriting the post-shutdown value.
		const generation = sessionGeneration;
		// A fresh Pi session must re-announce any standing unread mail, so clear the
		// baseline that suppresses duplicate notifications within a single session.
		cancelReaper();
		lastUnreadNotified = 0;
		mesgOn = true;
		shuttingDown = false;
		const start = lifecycle.then(async () => {
			await cancelStaleReapers();
			const startError = await ensureBiffRepl();
			// A failed start must not leave a live session behind in `biff who`.
			if (!startError) return startError;
			try {
				await endOwnedSession();
				return startError;
			} catch (error) {
				return `${startError}; ${errorMessage(error)}`;
			}
		});
		lifecycle = start.then(() => undefined);
		const err = await start;
		if (err) {
			ctx.ui.notify("biff-bridge: could not start biff REPL: " + err, "warning");
			return;
		}

		// The owned session is created under BIFF_TTY, so no `tty` rename is needed.

		// If the session shut down while we were starting up, do not install a
		// poll timer that would outlive this session (session_shutdown already ran
		// and cannot clear a timer created afterwards).
		if (generation !== sessionGeneration) return;

		if (sessionWarning) {
			ctx.ui.notify("biff-bridge: " + sessionWarning, "warning");
			sessionWarning = undefined;
		}
		if (ON_DEMO_RELAY) {
			ctx.ui.notify(
				"biff-bridge: no .punt-labs/biff config in " +
					(BIFF_CWD ?? process.cwd() + " or its parents") +
					", so biff uses its public demo relay. " +
					"Set BIFF_CWD to a directory with your team's biff config.",
				"warning",
			);
		}
		await pollUnread(ctx, generation);
		// Shutdown may have run during that poll and cleared the timer already.
		if (generation !== sessionGeneration) return;
		pollTimer = setInterval(() => {
			void pollUnread(ctx, generation);
		}, POLL_INTERVAL_MS);
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		sessionGeneration += 1;
		panel?.stop();
		panel = undefined;
		wakeScheduler.shutdown();
		talkMode = "idle";
		talkSnapshot = "";
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
		try {
			await tmux("send-keys", "-t", KEEP_SESSION, "-l", "exit");
			await tmux("send-keys", "-t", KEEP_SESSION, "Enter");
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				try {
					await tmux("has-session", "-t", KEEP_SESSION);
				} catch {
					return;
				}
			}
			await tmux("kill-session", "-t", KEEP_SESSION);
		} catch {
			// The REPL may already have exited.
		} finally {
			// End the session so it doesn't linger in `biff who` as a stale tty.
			// Chained after any startup still creating it, so neither can outlive shutdown.
			// Chained after any startup still in flight. That startup may have
			// launched a REPL after the teardown above, so kill it here too.
			const finalCleanup = async () => {
				await tmux("kill-session", "-t", KEEP_SESSION).catch(() => undefined);
				await endOwnedSession().catch((error: unknown) => {
					console.error(`biff-bridge: ${errorMessage(error)}`);
				});
				await removeStartupLog();
				// Only once the session is really gone; after a failed end the
				// reaper is the remaining cleanup attempt.
				if (!ownedSessionId) cancelReaper();
			};
			lifecycle = lifecycle.then(finalCleanup);
			// A startup stuck on the lock or a slow relay must not hold Pi's exit
			// hostage. After SHUTDOWN_WAIT_MS, stop waiting: the chained cleanup
			// still runs whenever that startup finishes, and startup checks the
			// shutdown flag before launching anything.
			const settled = await Promise.race([
				lifecycle.then(() => true),
				new Promise<false>((resolve) => setTimeout(() => resolve(false), SHUTDOWN_WAIT_MS).unref()),
			]);
			// Pi may exit before that startup finishes, taking the chained cleanup
			// with it. Leave a detached reaper that outlives Pi and ends the session
			// once creation can have finished. The name is unique to this process
			// and can't have been renamed yet, since the REPL never started.
			if (!settled) spawnShutdownReaper();
		}
	});

	registerTools({ registerTool: (tool) => registerOperation(pi, tool, () => sessionGeneration) });
}

function registerTools(pi: {
	registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]): void;
}): void {
	pi.registerTool({
		name: "biff_who",
		label: "Biff Who",
		description:
			"Show active team members and what they are working on. " +
			"Returns the biff who table from the durable biff session.",
		parameters: { type: "object", properties: {} },
		async execute() {
			try {
				return result(await biffCommand("who"));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_read",
		label: "Biff Read",
		description:
			"Check inbox for new messages. Marks all as read. " +
			"Returns message content from the durable biff session.",
		parameters: { type: "object", properties: {} },
		async execute() {
			try {
				const generation = sessionGeneration;
				const mail = await biffCommand("read");
				if (generation === sessionGeneration && panel?.read(mail)) lastUnreadNotified = 0;
				return result(mail);
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_write",
		label: "Biff Write",
		description:
			"Send a message to a teammate. The target should be " +
			"a user:tty address from biff_who output.",
		parameters: {
			type: "object",
			properties: {
				to: { type: "string", description: "Target address (e.g. claude:tty4)" },
				message: { type: "string", description: "Message text to send" },
			},
			required: ["to", "message"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { to: string; message: string };
			const invalid = checkToken(params.to, "to");
			if (invalid) return result(invalid);
			const message = textArg(params.message, "message");
			if ("error" in message) return result(message.error);
			try {
				return result(await biffCommand(biffLine("write", params.to.trim(), message.text)));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_plan",
		label: "Biff Plan",
		description: "Set or clear what you are currently working on. Visible via biff_who.",
		parameters: {
			type: "object",
			properties: {
				text: { type: "string", description: "Plan text describing current work" },
				clear: { type: "boolean", description: "Clear the current plan" },
			},
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { text?: string; clear?: boolean };
			const text = params.text?.trim();
			if (!params.clear && !text) {
				return result("Provide non-empty text or set clear=true.");
			}
			let command = "plan clear";
			if (!params.clear) {
				const plan = textArg(text ?? "", "text");
				if ("error" in plan) return result(plan.error);
				command = biffLine("plan", plan.text);
			}
			try {
				return result(await biffCommand(command));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_finger",
		label: "Biff Finger",
		description: "Check what a specific user is working on and their availability.",
		parameters: {
			type: "object",
			properties: {
				user: { type: "string", description: "User to look up (e.g. claude:tty4)" },
			},
			required: ["user"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { user: string };
			const invalid = checkToken(params.user, "user");
			if (invalid) return result(invalid);
			try {
				return result(await biffCommand(biffLine("finger", params.user.trim())));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_status",
		label: "Biff Status",
		description: "Show relay connection, identity, session, unread count, and wall.",
		parameters: { type: "object", properties: {} },
		async execute() {
			try {
				return result(await biffCommand("status"));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_last",
		label: "Biff Last",
		description: "Show recent biff session login and logout history.",
		parameters: {
			type: "object",
			properties: {
				user: { type: "string", description: "Optional user filter" },
				count: { type: "number", description: "Maximum entries, 1 through 100" },
			},
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { user?: string; count?: number };
			const normalizedCount =
				params.count === undefined
					? undefined
					: Math.min(100, Math.max(1, Math.trunc(params.count)));
			const args = normalizedCount === undefined ? [] : ["--count", String(normalizedCount)];
			if (params.user) {
				const invalid = checkToken(params.user, "user");
				if (invalid) return result(invalid);
				args.push(params.user.trim());
			}
			try {
				return result(await biffCommand(biffLine("last", ...args)));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_wall",
		label: "Biff Wall",
		description: "Read, post, or clear the team wall broadcast.",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["read", "post", "clear"] },
				message: { type: "string", description: "Broadcast text for post" },
				duration: { type: "string", description: "Optional duration such as 30m or 2h" },
			},
			required: ["action"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as {
				action: "read" | "post" | "clear";
				message?: string;
				duration?: string;
			};
			let command = "wall";
			if (params.action === "clear") command = "wall clear";
			if (params.action === "post") {
				if (!params.message?.trim()) {
					return result("A non-empty message is required to post the wall.");
				}
				const message = textArg(params.message, "message");
				if ("error" in message) return result(message.error);
				const args = [message.text];
				if (params.duration) {
					const invalid = checkToken(params.duration, "duration");
					if (invalid) return result(invalid);
					args.push(params.duration.trim());
				}
				command = biffLine("wall", ...args);
			}
			try {
				return result(await biffCommand(command));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_mesg",
		label: "Biff Mesg",
		description: "Enable or suppress message notifications for this biff session.",
		parameters: {
			type: "object",
			properties: { value: { type: "string", enum: ["y", "n"] } },
			required: ["value"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { value: "y" | "n" };
			try {
				const output = await biffCommand("mesg " + params.value);
				// Only biff's own confirmation changes the footer; a refusal (talk
				// active, REPL down) leaves the setting as it was.
				const confirmed = /^is ([yn])\s*$/m.exec(output)?.[1];
				if (confirmed) mesgOn = confirmed === "y";
				return result(output);
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_tty",
		label: "Biff TTY",
		description: "Rename this biff session's human-readable TTY alias.",
		parameters: {
			type: "object",
			properties: { name: { type: "string", description: "Unique TTY alias" } },
			required: ["name"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { name: string };
			const invalid = checkToken(params.name, "name");
			if (invalid) return result(invalid);
			try {
				return result(await biffCommand(biffLine("tty", params.name.trim())));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_timestamps",
		label: "Biff Timestamps",
		description: "Turn timestamps on or off for subsequently displayed talk messages.",
		parameters: {
			type: "object",
			properties: { value: { type: "string", enum: ["on", "off"] } },
			required: ["value"],
		},
		async execute(_toolCallId, rawParams) {
			const params = rawParams as { value: "on" | "off" };
			try {
				return result(await biffCommand("timestamps " + params.value));
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_talk_start",
		label: "Biff Talk Start",
		description: "Invite a specific user:tty session to talk, or accept their pending invite.",
		parameters: {
			type: "object",
			properties: {
				to: { type: "string", description: "Specific user:tty address" },
				opening: { type: "string", description: "Optional opening message" },
			},
			required: ["to"],
		},
		async execute(_toolCallId, rawParams) {
			if (talkMode !== "idle") return result("A talk session is already active.");
			const params = rawParams as { to: string; opening?: string };
			const invalid = checkToken(params.to, "to");
			if (invalid) return result(invalid);
			// biff parses "talk" by whitespace, not shlex: quotes would arrive
			// literally, so the opening is flattened to one line but not quoted.
			let opening = "";
			if (params.opening?.trim()) {
				const flat = textArg(params.opening, "opening");
				if ("error" in flat) return result(flat.error);
				opening = flat.text;
			}
			// Close the idle gate synchronously, before any await, so a second talk start
			// or an ordinary biff tool issued in the same turn cannot slip past it.
			talkMode = "waiting";
			const command = "talk " + params.to.trim() + (opening ? " " + opening : "");
			try {
				const { delta, pane } = await sendAndWaitForTalkEvent(command, [
					"Waiting for ",
					"Connected to ",
					" is not online.",
					"Talk needs a specific session",
					"Already in a talk",
					"Error:",
				]);
				if (delta.includes("Connected to ")) talkMode = "connected";
				else if (delta.includes("Waiting for ")) talkMode = "waiting";
				else talkMode = "idle";
				if (talkMode === "idle") return result(delta);
				// Baseline from the pane observed at event time so a peer line that lands
				// during/just after connection is not folded into the snapshot and lost.
				talkSnapshot = pane;
				return result(delta);
			} catch (error) {
				talkMode = "idle";
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_talk_read",
		label: "Biff Talk Read",
		description: "Read newly arrived talk activity and refresh connection state.",
		parameters: {
			type: "object",
			properties: {
				timeoutMs: { type: "number", description: "Wait up to this many milliseconds" },
			},
		},
		async execute(_toolCallId, rawParams) {
			if (talkMode === "idle") return result("No active talk session.");
			const params = rawParams as { timeoutMs?: number };
			const timeout = Math.max(0, Math.min(params.timeoutMs ?? 0, 10_000));
			try {
				const output = await readTalkDelta(timeout);
				if (isTalkHangup(output)) {
					// The talk is over on the relay; reset local state unconditionally so a
					// failed REPL rebuild cannot wedge the bridge and re-send end on retry.
					try {
						await restartOwnedRepl();
					} finally {
						talkMode = "idle";
						talkSnapshot = "";
					}
				}
				return result(output);
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_talk_send",
		label: "Biff Talk Send",
		description: "Send one line to the currently connected talk partner.",
		parameters: {
			type: "object",
			properties: { message: { type: "string", description: "Talk message" } },
			required: ["message"],
		},
		async execute(_toolCallId, rawParams) {
			if (talkMode !== "connected") return result("Talk is not connected yet.");
			const params = rawParams as { message: string };
			// Talk lines are sent exactly as typed (no shlex), so flatten, don't quote.
			const message = textArg(params.message, "message");
			if ("error" in message) return result(message.error);
			try {
				// Use the pane observed at send completion as the baseline so a peer line
				// arriving right after our send is not folded into the snapshot and lost.
				talkSnapshot = await sendTalkLine(message.text);
				return result("Talk message sent.");
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});

	pi.registerTool({
		name: "biff_talk_end",
		label: "Biff Talk End",
		description: "End a connected talk or withdraw a pending invitation.",
		parameters: { type: "object", properties: {} },
		async execute() {
			if (talkMode === "idle") return result("No active talk session.");
			try {
				const { delta } = await sendAndWaitForTalkEvent("end", [" ended.", " cancelled."]);
				// The talk is over on the relay; reset local state unconditionally so a
				// failed REPL rebuild cannot wedge the bridge and re-send end on retry.
				try {
					await restartOwnedRepl();
				} finally {
					talkMode = "idle";
					talkSnapshot = "";
				}
				return result(delta);
			} catch (error) {
				return result("Failed: " + errorMessage(error));
			}
		},
	});
}

interface StatusContext {
	ui: {
		setStatus(id: string, text: string | undefined): void;
		notify(msg: string, type: "info" | "warning" | "error"): void;
		theme?: {
			fg(color: "warning" | "error" | "muted", text: string): string;
			bold(text: string): string;
		};
	};
}

// Colours from Pi's theme, matching biff's statusline: unread in bold
// warning colour, the wall in the error colour.
function themeStyle(ctx: StatusContext): StatusStyle | undefined {
	const theme = ctx.ui.theme;
	if (!theme) return undefined;
	return {
		unread: (text) => theme.bold(theme.fg("warning", text)),
		wall: (text) => theme.fg("error", text),
		dim: (text) => theme.fg("muted", text),
	};
}

// Refresh the footer from `status` and announce new unread mail. Runs at
// startup and every POLL_INTERVAL_MS while the REPL is idle.
async function pollUnread(ctx: StatusContext, generation: number) {
	if (queuedCommands > 0 || talkMode !== "idle") return;
	try {
		const output = await biffCommand("status");
		// The session may have shut down while we awaited `status`; if so, do not
		// enqueue a wake or write UI that belongs to a replacement session.
		if (generation !== sessionGeneration) return;
		const status = parseBiffStatus(output);
		if (!status) return panel?.unavailable();
		panel?.update(
			status,
			mesgOn,
			formatBiffStatus(status, { mesgOn, demoRelay: ON_DEMO_RELAY }, themeStyle(ctx)),
			!!status.wall || ON_DEMO_RELAY,
		);
		const count = status.unread;
		if (count > lastUnreadNotified) {
			ctx.ui.notify("biff: " + String(count) + " unread message(s)", "info");
		}
		lastUnreadNotified = count;
	} catch {
		if (generation === sessionGeneration) panel?.unavailable();
	}
}
