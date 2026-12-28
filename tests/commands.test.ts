import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { it, expect, vi } from "vitest";
import bridge from "../extensions/biff-bridge.js";
import { commandArgs } from "../lib/biff-commands.js";

it.each([
	["who", "", {}],
	["read", "", {}],
	["write", "alex:tty1 Jim's  notes", { to: "alex:tty1", message: "Jim's  notes" }],
	["finger", "alex", { user: "alex" }],
	["plan", "clear", { clear: true }],
	["plan", "A plan", { text: "A plan" }],
	["wall", "", { action: "read" }],
	["wall", "clear", { action: "clear" }],
	["wall", '"Maintenance in 2h"', { action: "post", message: "Maintenance in 2h" }],
	["wall", "hello\nclear", { action: "post", message: "hello / clear" }],
	["write", "alex hello\nthere", { to: "alex", message: "hello / there" }],
	["wall", "Build done 30m", { action: "post", message: "Build done", duration: "30m" }],
	["last", "alex 4", { user: "alex", count: 4 }],
	["last", "5", { count: 5 }],
	["last", "", {}],
	["tty", "desk", { name: "desk" }],
	["mesg", "n", { value: "n" }],
	["timestamps", "on", { value: "on" }],
	["talk", "alex:tty1 Hi", { to: "alex:tty1", opening: "Hi" }],
	["talk-send", "hi", { message: "hi" }],
] as const)("parses %s %s", (verb, input, expected) => {
	expect(commandArgs(verb, input)).toEqual(expected);
});
it.each([
	["read", "something"],
	["who", "bad"],
	["write", "alex"],
	["wall", "hello\u0000clear"],
	["talk-send", "end"],
	["talk-send", " END "],
	["last", "101"],
	["last", "alex 4 5"],
	["mesg", "on"],
	["tty", "two words"],
	["talk-send", ""],
	["plan", ""],
	["talk-end", "now"],
])("rejects malformed %s input before dispatch", (name, value) => {
	expect(commandArgs(name, value)).toBeUndefined();
});

it("does not display a delayed reply in a replacement session", async () => {
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
	const notify = vi.fn();
	let session = "first";
	const ctx = {
		ui: { notify },
		sessionManager: { getSessionId: () => session },
	} as unknown as ExtensionCommandContext;
	bridge({
		on: vi.fn(),
		registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
		registerCommand: (name: string, spec: Parameters<ExtensionAPI["registerCommand"]>[1]) =>
			commands.set(name, spec),
	} as unknown as ExtensionAPI);
	const read = tools.get("biff_read");
	const command = commands.get("biff:read");
	if (!read || !command) throw Error("missing read");
	read.execute = () =>
		Promise.resolve({ content: [{ type: "text", text: "private" }], details: {} });
	const reply = command.handler("", ctx);
	session = "second";
	await reply;
	expect(notify).not.toHaveBeenCalled();
	await command.handler("", ctx);
	expect(notify).toHaveBeenCalledWith("private", "info");
});
