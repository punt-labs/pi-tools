import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Several files launch process trees with real subsecond deadlines.
		// Avoid starting an SDK and a shell tree per CPU at the same time.
		maxWorkers: 2,
		include: ["tests/**/*.test.ts"],
		exclude: ["node_modules", ".direnv"],
	},
});
