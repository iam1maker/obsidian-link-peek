import type { LinkMetadata, MetadataResult } from "./metadata/types";

export interface CacheEntry {
	result: MetadataResult;
	fetchedAt: number;
	lastAccess: number;
}

export interface CacheOptions {
	/** Successful lookups count as fresh this long; after that they are stale but still served. */
	ttlMs: number;
	/** Failures are retried sooner: a site that was down should not stay "broken" for a week. */
	failureTtlMs: number;
	maxEntries: number;
}

export type SerializedCache = Record<string, CacheEntry>;

/** Fragments never reach the server, so `#a` and `#b` are the same page. */
export function normalizeUrl(raw: string): string {
	try {
		const url = new URL(raw.trim());
		url.hash = "";
		return url.toString();
	} catch {
		return raw.trim();
	}
}

/**
 * In-memory metadata cache with LRU eviction. Successful lookups never vanish
 * on age: past the TTL they turn stale and are still served, so a title that
 * was on screen yesterday does not disappear today (the service refreshes stale
 * entries in the background). Failures expire on their own, shorter TTL.
 * Persistence is the caller's job: `toJSON()` / `fromJSON()` round-trip plain objects
 * so the plugin can store it with `saveData()`.
 *
 * The entry Map doubles as the LRU order: the least recently used entry is
 * always the first key, touches move entries to the tail, and eviction just
 * pops the head. That keeps `get()`/`set()` O(1) with no sorting.
 */
export class MetadataCache {
	private entries = new Map<string, CacheEntry>();
	/** Bumped per content change; renderers key their caches off it (see `version`). */
	private versions = new Map<string, number>();
	private versionCounter = 0;
	private readonly now: () => number;

	constructor(
		private options: CacheOptions,
		now: () => number = () => Date.now(),
	) {
		this.now = now;
	}

	setOptions(options: Partial<CacheOptions>): void {
		this.options = { ...this.options, ...options };
		this.evict();
	}

	get size(): number {
		return this.entries.size;
	}

	get(url: string): MetadataResult | null {
		const key = normalizeUrl(url);
		const entry = this.entries.get(key);
		if (!entry) return null;
		if (this.isExpired(entry)) {
			this.entries.delete(key);
			this.versions.delete(key);
			return null;
		}
		entry.lastAccess = this.now();
		// LRU touch: move to the tail. Mutating `lastAccess` alone persists nothing;
		// only `set()`/`delete()`/`clear()` mark content as changed.
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.result;
	}

	/** A successful entry older than the TTL: still served, due for a refresh. */
	isStale(url: string): boolean {
		const entry = this.entries.get(normalizeUrl(url));
		return !!entry && entry.result.ok && this.now() - entry.fetchedAt > this.options.ttlMs;
	}

	/**
	 * Store a result. Returns true when the entry's content actually changed
	 * (new URL, or a different result); an identical revalidation answer returns
	 * false and bumps no version, so callers can skip notifications and disk
	 * writes for content that did not move. `fetchedAt`/`lastAccess` refresh
	 * either way: the fetch succeeded, the entry is young again.
	 */
	set(url: string, result: MetadataResult): boolean {
		const key = normalizeUrl(url);
		const timestamp = this.now();
		const existing = this.entries.get(key);
		const changed = !existing || !sameResult(existing.result, result);
		this.entries.delete(key);
		this.entries.set(key, { result, fetchedAt: timestamp, lastAccess: timestamp });
		this.evict();
		if (changed) this.versions.set(key, ++this.versionCounter);
		return changed;
	}

	delete(url: string): boolean {
		const key = normalizeUrl(url);
		this.versions.delete(key);
		return this.entries.delete(key);
	}

	clear(): void {
		this.entries.clear();
		this.versions.clear();
	}

	/**
	 * A per-URL revision number, bumped whenever that entry's content changes.
	 * Renderers fold it into their cache keys so a background refresh that swaps
	 * the og:image/favicon always redraws, even when two results would produce
	 * the same field-joined key.
	 */
	version(url: string): number {
		return this.versions.get(normalizeUrl(url)) ?? 0;
	}

	toJSON(): SerializedCache {
		const out: SerializedCache = {};
		for (const [key, entry] of this.entries) {
			if (!this.isExpired(entry)) out[key] = entry;
		}
		return out;
	}

	fromJSON(data: unknown): void {
		this.entries.clear();
		this.versions.clear();
		if (!data || typeof data !== "object") return;
		const restored: [string, CacheEntry][] = [];
		for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
			if (isCacheEntry(value) && !this.isExpired(value)) restored.push([key, value]);
		}
		// Serialized order is meaningless (and object key order is insertion
		// order), so rebuild the LRU order explicitly: oldest lastAccess first,
		// which makes eviction pop the genuinely least recently used entry.
		restored.sort((a, b) => a[1].lastAccess - b[1].lastAccess);
		for (const [key, entry] of restored) this.entries.set(key, entry);
		this.evict();
	}

	/** Only failures expire; successes go stale instead (see `isStale`). */
	private isExpired(entry: CacheEntry): boolean {
		return !entry.result.ok && this.now() - entry.fetchedAt > this.options.failureTtlMs;
	}

	/** Pop least recently used entries (the Map head) until we fit. No sorting. */
	private evict(): void {
		while (this.entries.size > this.options.maxEntries) {
			const oldest = this.entries.keys().next().value as string;
			this.entries.delete(oldest);
			this.versions.delete(oldest);
		}
	}
}

/** Field-by-field result comparison, so a revalidation that changed nothing is free. */
function sameResult(a: MetadataResult, b: MetadataResult): boolean {
	if (a.ok !== b.ok) return false;
	if (a.ok && b.ok) {
		const x = a.meta;
		const y = b.meta;
		return (
			x.url === y.url &&
			x.title === y.title &&
			x.description === y.description &&
			x.image === y.image &&
			x.favicon === y.favicon &&
			x.siteName === y.siteName &&
			x.contentType === y.contentType &&
			x.oembedUrl === y.oembedUrl &&
			x.fileKind === y.fileKind
		);
	}
	if (a.ok || b.ok) return false;
	return a.error === b.error && a.kind === b.kind;
}

function isCacheEntry(value: unknown): value is CacheEntry {
	if (!value || typeof value !== "object") return false;
	const entry = value as Partial<CacheEntry>;
	if (typeof entry.fetchedAt !== "number" || typeof entry.lastAccess !== "number") return false;
	const result = entry.result as Partial<MetadataResult> | undefined;
	if (!result || typeof result.ok !== "boolean") return false;
	if (result.ok) {
		const meta = (result as { meta?: Partial<LinkMetadata> }).meta;
		return !!meta && typeof meta.url === "string";
	}
	return typeof (result as { error?: unknown }).error === "string";
}
