import { normalizeUrl, type MetadataCache } from "../cache";
import type { LinkMetadata, MetadataResult } from "./types";

export type Fetcher = (url: string) => Promise<MetadataResult>;

/**
 * A change signal after cache content changed. `changed` carries the cache keys
 * (normalized URLs) affected; `null` means "possibly everything" (cache cleared,
 * settings changed). Subscribers filter redraws against it.
 */
export type ChangeListener = (changed: ReadonlySet<string> | null) => void;

/**
 * One consumer's interest in a fetch result (the hover card is one consumer,
 * prefetch is another). See `MetadataService.abandon`.
 */
export type FetchConsumer = object;

interface Inflight {
	promise: Promise<MetadataResult>;
	/** Consumers that may still walk away from this fetch. */
	consumers: Set<FetchConsumer>;
	/** True when at least one participant always wants the result cached (prefetch, retry). */
	unconditional: boolean;
}

/** A stale entry is refreshed at most this often, so a site that is down is not asked on every hover. */
const REVALIDATE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The single way to get metadata: cache first, one in-flight request per URL,
 * and one change signal for everyone who renders it (hover card, inline chips,
 * Reading view). Hover, prefetch and retry all go through here so a URL is
 * never fetched twice at once.
 *
 * Two performance rules live here as well:
 * - Late results are dropped when every consumer walked away (`abandon`), so a
 *   link the pointer swept past costs no cache write, no notification and no
 *   `data.json` rewrite. A fetch prefetch still waits on is never dropped.
 * - Change notifications are merged per tick into one call carrying the set of
 *   affected URLs, and a result identical to what is already cached triggers
 *   no notification at all.
 */
export class MetadataService {
	private inflight = new Map<string, Inflight>();
	private listeners = new Set<ChangeListener>();
	/** When each stale URL was last refreshed in the background. */
	private revalidatedAt = new Map<string, number>();
	/** Changed keys waiting for the merged notification. */
	private dirty = new Set<string>();
	private flushScheduled = false;

	constructor(
		readonly cache: MetadataCache,
		private fetcher: Fetcher,
		private now: () => number = () => Date.now(),
	) {}

	/** Cached result, success or recent failure. */
	get(url: string): MetadataResult | null {
		return this.cache.get(url);
	}

	/** Cached metadata for a successful lookup only. */
	peek(url: string): LinkMetadata | null {
		const result = this.cache.get(url);
		return result?.ok ? result.meta : null;
	}

	/** Per-URL cache revision, bumped when the entry's content changes (see `MetadataCache.version`). */
	version(url: string): number {
		return this.cache.version(url);
	}

	/**
	 * Cache first, fetch otherwise. Pass `consumer` when the caller may lose
	 * interest in the result; pair it with `abandon(consumer)`.
	 */
	lookup(url: string, consumer?: FetchConsumer): Promise<MetadataResult> {
		const cached = this.cache.get(url);
		if (cached) return Promise.resolve(cached);
		return this.fetch(url, false, consumer);
	}

	/**
	 * Refresh a stale entry in the background (hover does this). Resolves to the
	 * new result, or null when the entry is fresh or was refreshed recently. A
	 * failed refresh keeps the old metadata: stale beats an error card.
	 */
	revalidate(url: string, consumer?: FetchConsumer): Promise<MetadataResult | null> {
		if (!this.cache.isStale(url)) return Promise.resolve(null);
		const last = this.revalidatedAt.get(url);
		if (last !== undefined && this.now() - last < REVALIDATE_INTERVAL_MS) return Promise.resolve(null);
		this.revalidatedAt.set(url, this.now());
		return this.fetch(url, true, consumer);
	}

	/** Drop whatever is cached and fetch again (the Retry button). */
	refresh(url: string): Promise<MetadataResult> {
		this.cache.delete(url);
		return this.fetch(url);
	}

	clear(): void {
		this.cache.clear();
		this.dirty.clear();
		this.emit();
	}

	/**
	 * Called after every cache content change; `changed` holds the affected URLs
	 * (null = everything may have changed). Returns an unsubscribe function.
	 */
	onChange(listener: ChangeListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * A consumer gives up on the results it is waiting for (the hover card
	 * closed before its fetch landed). When every consumer of a request has
	 * abandoned it and nobody wanted it unconditionally, the late result is
	 * dropped: no cache write, no notification. The request itself is not
	 * cancelled — Obsidian's `requestUrl` has no cancellation — it is simply
	 * never acted on. Shared in-flight requests are unaffected as long as one
	 * participant (e.g. prefetch) still wants the answer.
	 */
	abandon(consumer: FetchConsumer): void {
		for (const record of this.inflight.values()) record.consumers.delete(consumer);
	}

	emit(changed: ReadonlySet<string> | null = null): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(changed);
			} catch (error) {
				console.error("[link-peek] change listener failed:", error);
			}
		}
	}

	/** Merge cache changes landing in the same tick into one notification. */
	private scheduleEmit(url: string): void {
		this.dirty.add(url);
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		queueMicrotask(() => {
			this.flushScheduled = false;
			const changed = this.dirty;
			this.dirty = new Set();
			if (changed.size > 0) this.emit(changed);
		});
	}

	private fetch(url: string, keepOnFailure = false, consumer?: FetchConsumer): Promise<MetadataResult> {
		const existing = this.inflight.get(url);
		if (existing) {
			// Hover and prefetch share one request per URL; joining consumers keep
			// each other's interest alive.
			if (consumer === undefined) existing.unconditional = true;
			else existing.consumers.add(consumer);
			return existing.promise;
		}
		const record: Inflight = {
			promise: null as unknown as Promise<MetadataResult>,
			consumers: new Set(consumer === undefined ? [] : [consumer]),
			unconditional: consumer === undefined,
		};
		const promise = this.fetcher(url)
			.then((result) => {
				if (!record.unconditional && record.consumers.size === 0) {
					// Everybody walked away: the answer is no longer wanted anywhere.
					return result;
				}
				const previous = keepOnFailure && !result.ok ? this.cache.get(url) : null;
				if (previous?.ok) return previous;
				if (this.cache.set(url, result)) this.scheduleEmit(normalizeUrl(url));
				return result;
			})
			.finally(() => this.inflight.delete(url));
		record.promise = promise;
		this.inflight.set(url, record);
		return promise;
	}
}
