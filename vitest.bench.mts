import { defineConfig } from "vitest/config";

// The micro-benchmarks live outside `tests/` so `npm test` stays fast;
// run them with `npm run bench`.
export default defineConfig({
	test: {
		include: ["scripts/bench.test.ts"],
		environment: "node",
	},
});
