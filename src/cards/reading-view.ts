import { MarkdownRenderChild, type Plugin } from "obsidian";
import { normalizeUrl } from "../cache";
import { divFor, openUrl, showLinkMenu } from "../inline/chip";
import { isBareAnchor, isHttpUrl } from "../inline/classify";
import type { InlineContext } from "../inline/context";
import type { LinkMetadata } from "../metadata/types";
import { isExcluded } from "../settings";
import { cardKey, renderCard, renderSkeleton } from "./render";

/** Rendered paragraphs that never become cards, matching the Live Preview rules. */
const SKIP_CONTAINERS = "li, blockquote, td, th, .callout";

/**
 * One paragraph holding nothing but one external link. The paragraph stays in the DOM,
 * hidden, so Obsidian's own handling of it is untouched and switching cards
 * off just shows it again.
 */
class CardReadingChild extends MarkdownRenderChild {
	private card: HTMLDivElement | null = null;
	private shown = "";

	constructor(
		private paragraph: HTMLElement,
		private url: string,
		/** The link text of a `[text](url)` paragraph; absent for a bare URL. */
		private label: string | undefined,
		private sourcePath: string,
		private ctx: InlineContext,
	) {
		super(paragraph);
	}

	onload(): void {
		this.register(
			this.ctx.onRefresh((changed) => {
				// Skip redraws that cannot touch this card.
				if (!changed || changed.has(normalizeUrl(this.url))) this.apply();
			}),
		);
		this.apply();
	}

	onunload(): void {
		this.restore();
	}

	private apply(): void {
		const settings = this.ctx.settings();
		const wanted =
			settings.blockCards !== "off" &&
			(this.label === undefined || settings.cardTextLinks) &&
			!this.ctx.optedOut(this.sourcePath) &&
			!isExcluded(this.url, settings.excludedDomains);
		const result = wanted ? this.ctx.service.get(this.url) : null;
		let meta: LinkMetadata | null;
		if (result?.ok) meta = result.meta;
		else if (wanted && !result && settings.blockCards === "fetch") meta = null;
		else {
			this.restore();
			return;
		}
		if (!meta) this.ctx.prefetch.enqueue([this.url]);

		const look = {
			compact: settings.compactCards,
			showImage: settings.showImages && !isExcluded(this.url, settings.noImageDomains),
			label: this.label,
		};
		const key = cardKey(meta, look, this.ctx.service.version(this.url));
		if (key === this.shown) return;
		this.shown = key;
		if (!this.card) {
			this.card = divFor(this.paragraph, "lpk-card");
			this.card.addEventListener("click", (event) => {
				if (event.button !== 0) return;
				event.preventDefault();
				openUrl(this.url);
			});
			this.card.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				showLinkMenu(event, this.url, {});
			});
			this.paragraph.after(this.card);
			this.paragraph.addClass("lpk-card-source");
		}
		if (meta) renderCard(this.card, meta, look);
		else renderSkeleton(this.card, look);
	}

	private restore(): void {
		this.card?.remove();
		this.card = null;
		this.shown = "";
		this.paragraph.removeClass("lpk-card-source");
	}
}

/**
 * The link when `p` is exactly one external link and nothing else: a bare URL,
 * or a `[text](url)` link (with its text as `label`). Links wrapping an image
 * (badges) are left alone. Whether text links become cards is decided later,
 * from the settings, so flipping the setting needs no re-render.
 */
function standaloneAnchor(p: HTMLElement): { url: string; label?: string } | null {
	if (p.closest(SKIP_CONTAINERS)) return null;
	const anchors = p.querySelectorAll<HTMLAnchorElement>("a.external-link");
	if (anchors.length !== 1) return null;
	const a = anchors[0];
	const url = a.getAttribute("href") ?? "";
	const text = a.textContent ?? "";
	if (!isHttpUrl(url) || (p.textContent ?? "").trim() !== text.trim()) return null;
	if (isBareAnchor(text, url)) return { url };
	if (a.querySelector("img")) return null;
	return { url, label: text.trim() };
}

/**
 * Registered before the inline titles so it sees each paragraph while its
 * link text is still the raw URL.
 */
export function registerReadingCards(plugin: Plugin, ctx: InlineContext): void {
	plugin.registerMarkdownPostProcessor((el, mdCtx) => {
		const paragraphs = el.matches("p") ? [el] : Array.from(el.querySelectorAll<HTMLElement>(":scope > p"));
		for (const p of paragraphs) {
			const link = standaloneAnchor(p);
			if (link) mdCtx.addChild(new CardReadingChild(p, link.url, link.label, mdCtx.sourcePath, ctx));
		}
	});
}
