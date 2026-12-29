/// <reference types="vite/client" />
import { expect, it, vi } from "vitest";

// Load the real SDK during module collection, as in the other extension tests.
// The test exercises registration, not the duration of a cold SDK import.
const extensions = import.meta.glob("../extensions/*.ts", { eager: true });

it("keeps Pi utilities available without registering a second Biff provider", () => {
	const tools: string[] = [];
	const commands: string[] = [];
	const host = {
		on: vi.fn(),
		registerTool: ({ name }: { name: string }) => tools.push(name),
		registerCommand: (name: string) => commands.push(name),
	};
	function isExtension(value: unknown): value is (api: typeof host) => void {
		return typeof value === "function";
	}
	for (const [file, extension] of Object.entries(extensions)) {
		if (!extension || typeof extension !== "object" || !("default" in extension)) {
			throw new Error(`Missing default export: ${file}`);
		}
		if (!isExtension(extension.default)) throw new Error(`Invalid extension: ${file}`);
		extension.default(host);
	}
	expect(tools).toEqual(expect.arrayContaining(["bash", "keep_run", "pi_coder"]));
	expect(commands).toEqual(expect.arrayContaining(["every", "keep"]));
	expect([...tools, ...commands].filter((name) => /^biff(?:$|:|_)/.test(name))).toEqual([]);
});
