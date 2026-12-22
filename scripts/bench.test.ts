/**
 * Micro-benchmarks for the perf/audit-20261222 changes. Run with `npm run bench`.
 * Each metric prints one JSON line so before/after runs can be diffed:
 *
 * 1. `cache.set_us_per_insert_at_2000` — LRU insert cost with the cache at its
 *    2000-entry ceiling (the evict path runs on every insert).
 * 2. `persist_triggers_hover_20_cached` — how many full `data.json` rewrites a
 *    session triggers when hovering 20 already-cached links whose pages have
 *    not changed (the entries are stale, so every hover revalidates). Each
 *    change signal reaches main.ts's debounced `saveAll`; with hovers more
 *    than 2s apart every trigger becomes one rewrite.
 * 3. `emits_25_prefetch_same_tick` — change notifications when 25 prefetch
 *    results land in the same tick (fetch mode, first open of a note).
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { MetadataCache } from "../src/cache";
import { MetadataService } from "../src/metadata/service";
import type { MetadataResult } from "../src/metadata/types";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const ok = (url: string): MetadataResult => ({
	ok: true,
	meta: { url, title: "t", description: null, image: null, favicon: null, siteName: null, contentType: "text/html" },
});

function clock(start = 1_000_000) {
	let now = start;
	return { now: () => now, advance: (ms: number) => (now += ms) };
}

/** One micro- and one macrotask turn, so any queued change-notification flush has run. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Vitest eats console output in some environments; write each metric to a JSONL file too. */
const RESULTS = join(process.cwd(), "bench-results.jsonl");
const record = (line: Record<string, unknown>): void => {
	console.log(JSON.stringify(line));
	appendFileSync(RESULTS, `${JSON.stringify(line)}\n`);
};

it("bench: resets the results file", () => {
	writeFileSync(RESULTS, "");
});

it("bench: cache.set throughput at maxEntries=2000", () => {
	const c = clock();
	const cache = new MetadataCache({ ttlMs: 7 * DAY, failureTtlMs: HOUR, maxEntries: 2000 }, c.now);
	for (let i = 0; i < 2000; i++) cache.set(`https://a.com/${i}`, ok(`https://a.com/${i}`));
	const t0 = performance.now();
	for (let i = 2000; i < 4000; i++) cache.set(`https://a.com/${i}`, ok(`https://a.com/${i}`));
	const usPerInsert = ((performance.now() - t0) / 2000) * 1000;
	record({ metric: "cache.set_us_per_insert_at_2000", value: +usPerInsert.toFixed(2) });
});

it("bench: persist triggers while hovering 20 already-cached links (stale, pages unchanged)", async () => {
	const c = clock();
	const cache = new MetadataCache({ ttlMs: 7 * DAY, failureTtlMs: HOUR, maxEntries: 2000 }, c.now);
	// The revalidate answers with the very same result the cache holds: the page did not change.
	const cached = new Map<string, MetadataResult>();
	const service = new MetadataService(cache, (url) => Promise.resolve(cached.get(url) ?? ok(url)), c.now);
	let persistTriggers = 0;
	service.onChange(() => persistTriggers++);

	const urls = Array.from({ length: 20 }, (_, i) => `https://site.com/article/${i}`);
	for (const url of urls) {
		cached.set(url, ok(url));
		await service.lookup(url);
	}
	await tick();

	c.advance(8 * DAY); // the cache came from a data.json written days ago: everything is stale
	persistTriggers = 0;
	for (const url of urls) {
		await service.revalidate(url);
		await tick(); // hovers happen more than 2s apart, so the write debounce never merges them
	}
	record({ metric: "persist_triggers_hover_20_cached", value: persistTriggers });
});

it("bench: change notifications for 25 prefetch results landing in one tick", async () => {
	const c = clock();
	const cache = new MetadataCache({ ttlMs: 7 * DAY, failureTtlMs: HOUR, maxEntries: 2000 }, c.now);
	const service = new MetadataService(cache, (url) => Promise.resolve(ok(url)), c.now);
	let emits = 0;
	let lastChangedUrls = 0;
	service.onChange((changed) => {
		emits++;
		lastChangedUrls = changed ? changed.size : -1;
	});

	const urls = Array.from({ length: 25 }, (_, i) => `https://site.com/page/${i}`);
	await Promise.all(urls.map((url) => service.lookup(url)));
	await tick();
	record({ metric: "emits_25_prefetch_same_tick", value: emits, changed_urls: lastChangedUrls });
});
