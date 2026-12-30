import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import * as registry from "./registry.js";
import { wakeScheduler } from "./wake-scheduler.js";

const exec = promisify(execFile);
const marker = "PI_KEEP_INSTANCE";
const format = `#{pid}:#{session_id}:#{${marker}}`;
const identityPattern = /^\d+:\$\d+:[a-f0-9-]+$/;
const owners = new WeakMap<registry.Kept, string>();
export const watchSnapshots = new Map<string, string>();

function tmux(...args: string[]) {
	return exec("tmux", args, { timeout: 5000, killSignal: "SIGKILL" });
}

async function inventory(): Promise<string[]> {
	try {
		const { stdout } = await tmux("list-sessions", "-F", format);
		const rows = stdout.trimEnd().split("\n");
		if (rows.some((row) => !/^\d+:\$\d+:/.test(row)))
			throw new Error("Invalid tmux session inventory");
		return rows;
	} catch (error) {
		const failure = error as { code?: number; stderr?: string };
		if (
			failure.code === 1 &&
			/^(?:no server running on .+|error connecting to .+ \(No such file or directory\))$/.test(
				failure.stderr?.trim() ?? "",
			)
		)
			return [];
		throw error;
	}
}

export async function launch(name: string, command: string) {
	const kept = registry.get(name);
	if (!kept) throw new Error("Missing session reservation");
	const token = randomUUID();
	try {
		const { stdout } = await tmux(
			"new-session",
			"-d",
			"-P",
			"-F",
			format,
			"-e",
			`${marker}=${token}`,
			"-s",
			kept.session,
			command,
		);
		const id = stdout.trim();
		if (!identityPattern.test(id) || !id.endsWith(`:${token}`))
			throw new Error("tmux did not confirm session identity");
		owners.set(kept, id);
	} catch (error) {
		// A failed spawn never reached tmux. Release the reservation immediately.
		const failure = error as NodeJS.ErrnoException;
		if (failure.syscall === "spawn" || failure.syscall === "spawn tmux") throw error;
		// Never repeat a launch after losing its reply. Recover only our marked session.
		let rows: string[];
		try {
			rows = await inventory();
		} catch {
			owners.set(kept, token);
			return `Start unconfirmed for ${name}. Use keep_list to check before retrying.`;
		}
		const recovered = rows.find((row) => identityPattern.test(row) && row.endsWith(`:${token}`));
		if (!recovered) throw error;
		owners.set(kept, recovered);
	}
	return undefined;
}

// Check inside the same server invocation as the action. A new server can
// reuse $0 immediately after a successful inventory on the old server.
export async function operate(kept: registry.Kept, action: "stop" | "capture" | "send", text = "") {
	const id = owners.get(kept);
	if (!id || registry.get(kept.name) !== kept) throw new Error(`Session ${kept.name} is not ready`);
	if (!identityPattern.test(id)) throw new Error("Unconfirmed tmux identity");
	const target = id.split(":")[1];
	if (action !== "send")
		return guarded(
			kept,
			id,
			action === "stop" ? `kill-session -t ${target}` : `capture-pane -p -t ${target}`,
		);
	// Bound each argv entry, check ownership on each chunk and submit only once.
	const bytes = Buffer.from(text + "\r");
	const size = 4096;
	for (let offset = 0; offset < bytes.length; offset += size) {
		const hex =
			bytes
				.subarray(offset, offset + size)
				.toString("hex")
				.match(/../g)
				?.join(" ") ?? "";
		await guarded(kept, id, `send-keys -t ${target} -H ${hex}`);
	}
	return "";
}
async function guarded(kept: registry.Kept, id: string, command: string) {
	if (registry.get(kept.name) !== kept) throw new Error("Session ended");
	const target = id.split(":")[1];
	const refused = randomUUID();
	const { stdout } = await tmux(
		"if-shell",
		"-F",
		"-t",
		target,
		`#{==:${format},${id}}`,
		command,
		`display-message -p ${refused}`,
	);
	if (stdout.trim() === refused) {
		forget(kept, true);
		throw new Error(`Session ${kept.name} was replaced`);
	}
	return stdout.trimEnd();
}

export function forget(kept: registry.Kept, ended = false) {
	const { name } = kept;
	if (registry.get(name) !== kept) return;
	const watching = wakeScheduler.cancel(`watch:${name}`);
	wakeScheduler.cancel(`after:${name}`);
	watchSnapshots.delete(name);
	registry.remove(name);
	if (ended && watching && kept.mode === "watch")
		wakeScheduler.enqueue(`watch:${name}:stopped`, {
			source: `keep_watch ended: ${name}`,
			content: `The watched session '${name}' is no longer running; the watch has stopped.`,
		});
}

export async function reconcile(name?: string) {
	const entries = registry
		.list()
		.filter((k) => owners.has(k) && (name === undefined || k.name === name));
	if (!entries.length) return;
	const active = new Set(await inventory());
	for (const entry of entries) {
		const id = owners.get(entry);
		if (!id || active.has(id)) continue;
		// A bare UUID means both the launch reply and the recovery probe failed.
		const recovered =
			!id.includes(":") &&
			[...active].find((row) => identityPattern.test(row) && row.endsWith(`:${id}`));
		if (recovered) owners.set(entry, recovered);
		else forget(entry, true);
	}
}
