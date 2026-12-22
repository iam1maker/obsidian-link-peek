import { describe, expect, it } from "vitest";
import { MetadataCache } from "../src/cache";
import { MetadataService } from "../src/metadata/service";
import type { MetadataResult } from "../src/metadata/types";

const ok = (title: string): MetadataResult => ({
	ok: true,
	meta: { url: "https://a.com", title, description: null, image: null, favicon: null, siteName: null, contentType: "text/html" },
});
const fail: MetadataResult = { ok: false, error: "HTTP 500", kind: "http" };

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function setup(responses: MetadataResult[]) {
	let now = 1_000_000;
	const clock = () => now;
	const cache = new MetadataCache({ ttlMs: 7 * DAY, failureTtlMs: HOUR, maxEntries: 100 }, clock);
	let calls = 0;
	const service = new MetadataService(cache, () => Promise.resolve(responses[Math.min(calls++, responses.length - 1)]), clock);
	const flush = () => Promise.resolve().then(() => Promise.resolve());
	const notifications: (ReadonlySet<string> | null)[] = [];
	service.onChange((changed) => notifications.push(changed));
	return { service, advance: (ms: number) => (now += ms), calls: () => calls, flush, notifications };
}

describe("MetadataService.revalidate", () => {
	it("leaves fresh entries alone", async () => {
		const { service, calls } = setup([ok("v1")]);
		await service.lookup("https://a.com");
		expect(await service.revalidate("https://a.com")).toBeNull();
		expect(calls()).toBe(1);
	});

	it("refreshes a stale entry and replaces it", async () => {
		const { service, advance } = setup([ok("v1"), ok("v2")]);
		await service.lookup("https://a.com");
		advance(8 * DAY);
		expect(service.peek("https://a.com")?.title).toBe("v1");
		const fresh = await service.revalidate("https://a.com");
		expect(fresh?.ok && fresh.meta.title).toBe("v2");
		expect(service.peek("https://a.com")?.title).toBe("v2");
	});

	it("keeps the old metadata when the refresh fails, and waits before trying again", async () => {
		const { service, advance, calls } = setup([ok("v1"), fail, ok("v3")]);
		await service.lookup("https://a.com");
		advance(8 * DAY);
		await service.revalidate("https://a.com");
		expect(service.peek("https://a.com")?.title).toBe("v1");
		expect(await service.revalidate("https://a.com")).toBeNull();
		expect(calls()).toBe(2);
		advance(HOUR + 1);
		await service.revalidate("https://a.com");
		expect(service.peek("https://a.com")?.title).toBe("v3");
	});
});

/** A fetcher whose single response lands only when the test says so. */
function deferredSetup() {
	let now = 1_000_000;
	const cache = new MetadataCache({ ttlMs: 7 * DAY, failureTtlMs: HOUR, maxEntries: 100 }, () => now);
	let resolve!: (result: MetadataResult) => void;
	const response = new Promise<MetadataResult>((r) => (resolve = r));
	const service = new MetadataService(cache, () => response, () => now);
	const notifications: (ReadonlySet<string> | null)[] = [];
	service.onChange((changed) => notifications.push(changed));
	const flush = () => Promise.resolve().then(() => Promise.resolve());
	return { service, resolve, notifications, flush };
}

describe("MetadataService.fetch abandonment", () => {
	it("drops a late result when every consumer walked away", async () => {
		const { service, resolve, notifications, flush } = deferredSetup();
		const token: object = {};
		const pending = service.lookup("https://a.com", token);
		service.abandon(token);
		resolve(ok("late"));
		await pending;
		await flush();
		// Not wanted anywhere anymore: no cache write, no notification, nothing to save.
		expect(service.get("https://a.com")).toBeNull();
		expect(notifications).toHaveLength(0);
	});

	it("keeps the result while another participant still wants it (prefetch + hover share one fetch)", async () => {
		const { service, resolve, notifications, flush } = deferredSetup();
		const token: object = {};
		const hover = service.lookup("https://a.com", token);
		const prefetch = service.lookup("https://a.com"); // no consumer: unconditional
		service.abandon(token);
		resolve(ok("shared"));
		expect(await hover).toEqual(ok("shared"));
		await prefetch;
		await flush();
		expect(service.peek("https://a.com")?.title).toBe("shared");
		expect(notifications).toHaveLength(1);
	});
});

describe("MetadataService change notifications", () => {
	it("merges same-tick results into one notification carrying the affected URLs", async () => {
		const { service, notifications, flush } = setup([ok("v1"), ok("v2")]);
		void service.lookup("https://a.com");
		void service.lookup("https://b.com");
		await flush();
		expect(notifications).toHaveLength(1);
		const changed = notifications[0];
		expect(changed).toEqual(new Set(["https://a.com/", "https://b.com/"]));
	});

	it("stays silent when a refresh returns the identical answer", async () => {
		const { service, advance, notifications, flush } = setup([ok("v1"), ok("v1")]);
		await service.lookup("https://a.com");
		await flush();
		expect(notifications).toHaveLength(1);
		advance(8 * DAY);
		await service.revalidate("https://a.com");
		await flush();
		// Same fields, same title: nothing content-changed, so nothing to redraw or persist.
		expect(notifications).toHaveLength(1);
	});
});
