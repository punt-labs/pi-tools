import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BiffStatus } from "./biff-status.js";

type Bus = Pick<ExtensionAPI["events"], "on" | "emit">;
interface Output {
	roster?: (signal: AbortSignal) => Promise<string>;
	notify(message: string): void;
	footer(text: string | undefined): void;
	enqueue(count: number): void;
	cancel(): void;
}
interface Mailbox {
	user: string;
	tty: string;
	repo: string;
	count: number;
	isTaking: boolean;
}

/** One conversation's inbox consent and local display. Never share wall or mail text. */
export class BiffPanel {
	private readonly path: string;
	private readonly stopListening: (() => void)[];
	private timer?: NodeJS.Timeout;
	private stopped = false;
	private previous?: number;
	private online?: { count: number; at: number };
	private checking?: AbortController;
	private refreshAt = 0;
	private retry = 1000;
	private choice = false;
	private mailbox?: Mailbox;
	private published?: object;
	private visible = false;
	private requested = false;
	private outage = false;
	private footer?: string;
	private keepFooter = false;
	constructor(
		home: string,
		private readonly session: string,
		private readonly bus: Bus,
		private readonly output: Output,
	) {
		this.path = join(home, "biff-wake", createHash("sha256").update(session).digest("hex"));
		const matches = (input: unknown) =>
			typeof input === "object" &&
			input !== null &&
			"session" in input &&
			input.session === session;
		this.stopListening = [
			bus.on("punt-panel:ready", (input) => {
				if (matches(input)) this.publish(true);
			}),
			bus.on("punt-panel:biff:refresh", (input) => {
				if (!matches(input)) return;
				if (this.outage) this.publish(true);
				else this.requested = true;
			}),
			bus.on("punt-panel:biff:shown", (input) => this.ack(input, true)),
			bus.on("punt-panel:biff:hidden", (input) => this.ack(input, false)),
		];
		this.persist(false, 500);
	}
	get enabled(): boolean {
		return this.choice;
	}
	command(input: string): void {
		if (this.stopped) return;
		if (!["wake", "wake-on", "wake-off"].includes(input)) {
			this.output.notify(
				`Biff wake ${this.choice ? "on" : "off"}. Use /biff wake to toggle, or /biff wake-on or /biff wake-off.`,
			);
			return;
		}
		clearTimeout(this.timer);
		this.choice = input === "wake" ? !this.choice : input === "wake-on";
		if (!this.choice) this.output.cancel();
		this.output.notify(
			this.choice
				? "Biff wake on. New mail can start billed turns."
				: "Biff wake off. A submitted turn may still run.",
		);
		this.persist(true, 500);
		this.publish(false);
	}
	private persist(write: boolean, delay: number): void {
		try {
			if (write && this.choice) mkdirSync(this.path, { recursive: true, mode: 0o700 });
			else {
				try {
					if (write) rmdirSync(this.path);
					else this.choice = lstatSync(this.path).isDirectory();
				} catch (error) {
					if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
				}
			}
			this.publish(false);
		} catch {
			if (delay === 500)
				this.output.notify(
					write
						? "Biff wake choice not saved. A restart may restore the previous choice. Retrying."
						: "Cannot load Biff wake. Retrying.",
				);
			this.timer = setTimeout(() => this.persist(write, Math.min(30000, delay * 2)), delay);
		}
	}
	update(status: BiffStatus, isTaking: boolean, footer: string, keepFooter: boolean): void {
		if (this.stopped) return;
		this.outage = false;
		const count = status.unread;
		const increased = this.previous !== undefined && count > this.previous;
		this.previous = count;
		this.mailbox = { user: status.user, tty: status.tty, repo: "", count, isTaking };
		this.footer = footer;
		this.keepFooter = keepFooter;
		this.publish(this.requested);
		this.draw();
		void this.presence();
		if (count === 0) this.output.cancel();
		if (increased && this.choice) this.output.enqueue(count);
	}
	read(reply: string): boolean {
		// A talk refusal or failed REPL start is also returned as text, not an exception.
		if (!/^(?:No new messages\.|(?:▶\s*)?[1-9]\d* new messages?\s*\n)/u.test(reply.trim()))
			return false;
		this.previous = 0;
		this.output.cancel();
		return true;
	}
	unavailable(): void {
		if (this.stopped) return;
		this.checking?.abort();
		this.outage = true;
		this.online = undefined;
		this.mailbox = undefined;
		this.published = undefined;
		this.visible = false;
		this.output.footer("Biff unavailable");
		this.publish(true);
	}
	private publish(force: boolean): void {
		if (this.stopped) return;
		if (this.outage && force)
			this.bus.emit("punt-panel:biff", {
				session: this.session,
				connected: true,
				unavailable: true,
			});
		if (!this.mailbox) return;
		const facts = {
			session: this.session,
			connected: true,
			wake: this.choice ? "on" : "off",
			mailbox: this.mailbox,
			...(this.online ? { online: this.online } : {}),
		};
		if (!force && JSON.stringify(facts) === JSON.stringify(this.published)) return;
		this.requested = false;
		this.visible = false;
		this.published = facts;
		this.bus.emit("punt-panel:biff", facts);
		this.draw();
	}
	private ack(input: unknown, visible: boolean): void {
		if (!this.published || input !== this.published || this.stopped) return;
		this.visible = visible;
		this.draw();
		if (visible) void this.presence();
		else this.checking?.abort();
	}
	private async presence(): Promise<void> {
		if (
			!this.visible ||
			this.stopped ||
			!this.output.roster ||
			this.checking ||
			Date.now() < this.refreshAt
		)
			return;
		const request = new AbortController();
		this.checking = request;
		try {
			const rows: unknown = JSON.parse(await this.output.roster(request.signal));
			if (
				!Array.isArray(rows) ||
				!rows.every(
					(row: unknown) =>
						typeof row === "object" &&
						row !== null &&
						"user" in row &&
						typeof row.user === "string" &&
						"tty" in row &&
						typeof row.tty === "string",
				)
			)
				throw new Error("Invalid Biff presence");
			if (request.signal.aborted) return;
			this.online = { count: rows.length, at: Date.now() };
			this.refreshAt = this.online.at + 60000;
			this.retry = 1000;
		} catch {
			if (request.signal.aborted) return;
			this.online = undefined;
			this.refreshAt = Date.now() + this.retry;
			this.retry = Math.min(this.retry * 2, 60000);
		} finally {
			this.checking = undefined;
			// A new acknowledgement can arrive before the cancelled read settles.
			if (request.signal.aborted) void this.presence();
		}
		this.publish(false);
	}
	private draw(): void {
		this.output.footer(this.visible && !this.keepFooter ? undefined : this.footer);
	}
	stop(): void {
		this.stopped = true;
		this.checking?.abort();
		clearTimeout(this.timer);
		this.output.cancel();
		for (const off of this.stopListening) off();
	}
}
