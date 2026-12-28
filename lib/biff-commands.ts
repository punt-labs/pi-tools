import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import { flattenText, hasControlChars } from "./biff-args.js";

type Args = Record<string, string | number | boolean>;

function last(text: string): Args | undefined {
	if (!text) return {};
	const parts = text.split(/\s+/);
	const tail = parts.at(-1) ?? "";
	const count = /^\d+$/.test(tail) ? Number(parts.pop()) : undefined;
	if (parts.length > 1 || (count !== undefined && (count < 1 || count > 100))) return undefined;
	const user = parts[0];
	return { ...(user ? { user } : {}), ...(count === undefined ? {} : { count }) };
}

/** Parse only the argument syntax. The registered tools own delivery and validation. */
export function commandArgs(name: string, input: string): Args | undefined {
	const freeText = ["wall", "plan", "talk-send", "write", "talk"].includes(name);
	if (!freeText && hasControlChars(input)) return undefined;
	const flat = flattenText(input);
	if ("error" in flat) return undefined;
	const text = flat.text;
	switch (name) {
		case "who":
		case "status":
		case "read":
		case "talk-read":
		case "talk-end":
			return text ? undefined : {};
		case "last":
			return last(text);
		case "write":
		case "talk": {
			const to = text.split(/\s+/, 1)[0];
			if (!to) return undefined;
			const message = text.slice(to.length).trimStart();
			if (name === "talk") return message ? { to, opening: message } : { to };
			return message ? { to, message } : undefined;
		}
		case "talk-send":
			return text && text.toLowerCase() !== "end" ? { message: text } : undefined;
		case "plan":
			return text === "clear" ? { clear: true } : text ? { text } : undefined;
		case "finger":
		case "tty":
			return /^\S+$/.test(text) ? { [name === "tty" ? "name" : "user"]: text } : undefined;
		case "mesg":
			return ["y", "n"].includes(text) ? { value: text } : undefined;
		case "timestamps":
			return ["on", "off"].includes(text) ? { value: text } : undefined;
		case "wall": {
			if (!text) return { action: "read" };
			if (text === "clear") return { action: "clear" };
			if (text.startsWith('"') && text.endsWith('"') && text.length > 2)
				return { action: "post", message: text.slice(1, -1) };
			const duration = /\s+(\d+[mhd])$/.exec(text);
			return duration
				? { action: "post", message: text.slice(0, duration.index), duration: duration[1] }
				: { action: "post", message: text };
		}
		default:
			return undefined;
	}
}

/** Register the same operation for direct use, without generating a model turn. */
export function registerOperation(
	pi: ExtensionAPI,
	tool: Parameters<ExtensionAPI["registerTool"]>[0],
	generation: () => number,
): void {
	pi.registerTool(tool);
	const name = tool.name
		.slice("biff_".length)
		.replaceAll("_", "-")
		.replace(/^talk-start$/, "talk");
	pi.registerCommand(`biff:${name}`, {
		description: tool.description,
		async handler(input, ctx) {
			const args = commandArgs(name, input);
			if (!args) {
				const advice =
					name === "talk-send" ? "Use /biff:talk-end to end a conversation." : tool.description;
				ctx.ui.notify(`Invalid arguments for /biff:${name}. ${advice}`, "warning");
				return;
			}
			const session = ctx.sessionManager.getSessionId();
			const started = generation();
			const reply = await tool.execute(`biff:${name}`, args, undefined, undefined, ctx);
			if (started !== generation() || session !== ctx.sessionManager.getSessionId()) return;
			const output = reply.content
				.map((item) => (item.type === "text" ? item.text : ""))
				.join("\n");
			ctx.ui.notify(stripVTControlCharacters(output), "info");
		},
	});
}
