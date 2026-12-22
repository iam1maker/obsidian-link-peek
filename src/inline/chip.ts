import { Menu, Notice } from "obsidian";
import { t } from "../i18n";
import type { ChipLabel } from "./label";

/**
 * A detached `<span>` owned by the window `near` lives in. Obsidian installs its DOM
 * helpers on every window, so a pop-out gets nodes from its own document.
 */
export function spanFor(near: Node, cls: string): HTMLSpanElement {
	return (near.win as Window & { createSpan: typeof createSpan }).createSpan({ cls });
}

/** The `<div>` counterpart of `spanFor`, for block widgets. */
export function divFor(near: Node, cls: string): HTMLDivElement {
	return (near.win as Window & { createDiv: typeof createDiv }).createDiv({ cls });
}

/** Fill an element with favicon + title. Shared by the Live Preview widget and Reading view anchors. */
export function fillChip(el: HTMLElement, label: ChipLabel): void {
	el.empty();
	if (label.favicon) appendIcon(el, label.favicon, "lpk-chip-icon");
	el.createSpan({ cls: "lpk-chip-title", text: label.title });
}

/**
 * Size attributes for favicon `<img>`s. Themes that stretch note images to the line width
 * (Minimal's "Maximize media", Obsidian's own max-width rule) skip images that carry a `width`;
 * the stylesheet still sets the size shown.
 */
export const ICON_SIZE_ATTRS = { width: "16", height: "16" } as const;

/**
 * Favicon images that already loaded, per document. A second chip with the
 * same source clones the loaded element instead of creating a new `<img>`:
 * one fetch (and one decode) per favicon per window, not one per card.
 */
const iconTemplates = new WeakMap<Document, Map<string, HTMLImageElement>>();

/** A favicon `<img>` that removes itself when the site has none, so no broken-image glyph ever shows. */
export function appendIcon(parent: HTMLElement, src: string, cls: string, prepend = false): HTMLImageElement {
	const doc = parent.ownerDocument;
	const templates = iconTemplates.get(doc) ?? new Map<string, HTMLImageElement>();
	iconTemplates.set(doc, templates);

	const template = templates.get(src);
	const img = template ? (template.cloneNode(false) as HTMLImageElement) : doc.createElement("img");
	img.className = cls;
	if (!template) {
		img.setAttribute("src", src);
		img.setAttribute("alt", "");
		img.setAttribute("referrerpolicy", "no-referrer");
		img.setAttribute("draggable", "false");
		// Icons never carry the card: decode late and fetch last.
		img.setAttribute("decoding", "async");
		img.setAttribute("fetchpriority", "low");
		for (const [name, value] of Object.entries(ICON_SIZE_ATTRS)) img.setAttribute(name, value);
		// Once it loaded, later same-src icons clone the bitmap instead of refetching.
		img.addEventListener(
			"load",
			() => {
				if (!templates.has(src)) templates.set(src, img);
			},
			{ once: true },
		);
	}
	if (prepend) parent.prepend(img);
	else parent.appendChild(img);
	img.addEventListener("error", () => img.remove(), { once: true });
	return img;
}

export function openUrl(url: string): void {
	// Obsidian routes window.open for http(s) to the system browser.
	activeWindow.open(url, "_blank");
}

export interface LinkMenuActions {
	/** Reveal the raw URL in the editor for editing. Absent in Reading view. */
	edit?: () => void;
	/** Open the Link Peek card pinned next to the link. Absent where the link already is a card. */
	peek?: () => void;
}

export function showLinkMenu(event: MouseEvent, url: string, actions: LinkMenuActions): void {
	const menu = new Menu();
	menu.addItem((item) => item.setTitle(t("menu.open")).setIcon("external-link").onClick(() => openUrl(url)));
	if (actions.peek) {
		const peek = actions.peek;
		menu.addItem((item) => item.setTitle(t("menu.preview")).setIcon("panel-top").onClick(peek));
	}
	menu.addItem((item) =>
		item
			.setTitle(t("menu.copy"))
			.setIcon("copy")
			.onClick(() => {
				void navigator.clipboard.writeText(url).then(
					() => new Notice(t("notice.copied")),
					(error: unknown) => console.error("[link-peek] copy failed:", error),
				);
			}),
	);
	if (actions.edit) {
		const edit = actions.edit;
		menu.addItem((item) => item.setTitle(t("menu.edit")).setIcon("pencil").onClick(edit));
	}
	menu.showAtMouseEvent(event);
}
