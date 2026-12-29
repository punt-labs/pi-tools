import { readdirSync } from "node:fs";
import { expect, it, vi } from "vitest";

it("keeps Pi utilities available without registering a second Biff provider", async () => {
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
	for (const file of readdirSync(new URL("../extensions/", import.meta.url))) {
		if (!file.endsWith(".ts")) continue;
		const stem = file.slice(0, -3);
		const extension: unknown = await import(`../extensions/${stem}.ts`);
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
