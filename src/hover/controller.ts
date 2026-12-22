import { Component, type Editor, Notice, Platform, type Plugin } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { t } from "../i18n";
import type { FetchConsumer, MetadataService } from "../metadata/service";
import type { MetadataResult } from "../metadata/types";
import { isExcluded, type LinkPeekSettings } from "../settings";
import { asElement, LinkPopover, type PopoverState } from "./popover";
import { urlFromAnchor, urlFromCanvasNode, urlFromEditor } from "./resolve-dom";
import { urlAtOffset } from "./resolve-editor";
import { urlFromTextNode } from "./resolve-text";
import { isModifierKey, modifierHeld, movedBeyond, type Point } from "./trigger";

/** Grace period when leaving the link so the pointer can travel into the card. */
const HIDE_DELAY_MS = 220;

/** A link the pointer is resting on whose card has not opened yet. */
interface PendingHover {
	url: string;
	target: Element;
	/** Latest pointer event over the link; the card is anchored where the pointer finally rests. */
	event: MouseEvent;
}

/** Everything we hold per window: the listeners (Components, so they unload together) and the card. */
interface WindowBinding {
	doc: Document;
	/** mouseover/mousemove/mouseout, bound only while hover previews are enabled. */
	mouse: Component | null;
	/** keydown/scroll/mousedown, bound only while a hover is pending or a card is open. */
	extra: Component | null;
	popover: LinkPopover;
}

/**
 * Document-level `mouseover` and `mousemove` listeners drive everything.
 * Delegation means we never have to re-attach handlers when Obsidian re-renders
 * a view, and the same code path serves Reading view, Live Preview and Canvas.
 * `mousemove` matters in the editor, where one `.cm-line` element can hold
 * several links: `mouseover` fires once per element, movement tells us which
 * link the pointer is actually on.
 *
 * Pop-out windows have their own `document`, so listeners and the card are
 * bound per window; hover state (pending link, open card) is shared, since
 * only one card is ever open.
 */
export class HoverController {
	private bindings = new Map<Document, WindowBinding>();
	/** The card currently shown (or about to be), in whichever window. */
	private active: LinkPopover | null = null;
	private showTimer: number | null = null;
	private hideTimer: number | null = null;
	private pending: PendingHover | null = null;
	private currentUrl: string | null = null;
	private currentAnchor: Element | null = null;
	/** Last pointer position we acted on; movement is measured from here. */
	private lastPointer: Point | null = null;
	/** Our interest in the in-flight fetch for the open card; dropped when the card closes first. */
	private fetchToken: FetchConsumer | null = null;

	constructor(
		private plugin: Plugin,
		private service: MetadataService,
		private settings: () => LinkPeekSettings,
	) {
		const { workspace } = plugin.app;

		this.bindWindow(document);
		// Pop-outs that already exist when the plugin loads (enable at runtime, reload).
		workspace.iterateAllLeaves((leaf) => this.bindWindow(leaf.view.containerEl.ownerDocument));
		plugin.registerEvent(workspace.on("window-open", (_win, win) => this.bindWindow(win.document)));
		plugin.registerEvent(workspace.on("window-close", (_win, win) => this.unbindWindow(win.document)));

		plugin.register(() => this.destroy());
	}

	private bindWindow(doc: Document): void {
		if (this.bindings.has(doc)) return;
		const popover: LinkPopover = new LinkPopover(doc, {
			options: () => {
				const s = this.settings();
				return {
					showImage: (url) => s.showImages && !isExcluded(url, s.noImageDomains),
					descriptionLines: s.descriptionLines,
					compact: s.compactCards,
				};
			},
			onPinChange: (pinned) => popover.setPinned(pinned),
			onClose: () => this.hideNow(true),
			onRetry: (url) => void this.retry(popover, url),
		});
		this.bindings.set(doc, { doc, mouse: null, extra: null, popover });
		this.syncListeners();
	}

	private unbindWindow(doc: Document): void {
		const binding = this.bindings.get(doc);
		if (!binding) return;
		if (this.active === binding.popover) this.hideNow(true);
		if (binding.mouse) this.plugin.removeChild(binding.mouse);
		if (binding.extra) this.plugin.removeChild(binding.extra);
		binding.popover.destroy();
		this.bindings.delete(doc);
	}

	/**
	 * Listeners are bound only while they can matter: the mouse listeners exist
	 * only while hover previews are enabled, and keydown/scroll/mousedown only
	 * while a hover is pending or a card is open (Esc closes a pinned card,
	 * scroll and click dismiss an unpinned one). Idle cost per window is 3
	 * listeners instead of 6, and 0 with hover previews disabled.
	 */
	private syncListeners(): void {
		const wantMouse = this.settings().enabled;
		const activeDoc = this.active?.doc ?? this.pending?.target.ownerDocument ?? null;
		for (const binding of this.bindings.values()) {
			const { doc } = binding;
			if (wantMouse && !binding.mouse) {
				const mouse = new Component();
				this.plugin.addChild(mouse);
				mouse.registerDomEvent(doc, "mouseover", this.onMouseOver);
				mouse.registerDomEvent(doc, "mousemove", this.onMouseMove, { passive: true });
				mouse.registerDomEvent(doc, "mouseout", this.onMouseOut);
				binding.mouse = mouse;
			} else if (!wantMouse && binding.mouse) {
				this.plugin.removeChild(binding.mouse);
				binding.mouse = null;
			}
			const wantExtra = activeDoc === doc;
			if (wantExtra && !binding.extra) {
				const extra = new Component();
				this.plugin.addChild(extra);
				extra.registerDomEvent(doc, "keydown", this.onKeyDown);
				extra.registerDomEvent(doc, "scroll", this.onScroll, { capture: true, passive: true });
				extra.registerDomEvent(doc, "mousedown", this.onMouseDown, { capture: true });
				binding.extra = extra;
			} else if (!wantExtra && binding.extra) {
				this.plugin.removeChild(binding.extra);
				binding.extra = null;
			}
		}
	}

	/** Re-evaluate the listener set after a settings change (`enabled` flipped). */
	refreshBindings(): void {
		this.syncListeners();
	}

	private popoverFor(doc: Document): LinkPopover {
		this.bindWindow(doc);
		return this.bindings.get(doc)!.popover;
	}

	private get pinned(): boolean {
		return this.active?.pinned ?? false;
	}

	private resolveUrl(target: Element, event: MouseEvent): string | null {
		// A link card already is the preview; a hover card on top of it only repeats it.
		if (target.closest(".lpk-card")) return null;
		const { app } = this.plugin;
		const settings = this.settings();
		const url =
			urlFromAnchor(target) ??
			urlFromEditor(app, target, event) ??
			(settings.enableCanvas ? urlFromCanvasNode(app, target) : null) ??
			urlFromTextNode(target, event);
		if (!url || isExcluded(url, settings.excludedDomains)) return null;
		return url;
	}

	private onMouseOver = (event: MouseEvent): void => {
		this.onPointer(event, false);
	};

	private onMouseMove = (event: MouseEvent): void => {
		// Nothing armed and nothing open: the common case, keep it free.
		if (!this.pending && !this.currentUrl) return;
		if (!movedBeyond(this.lastPointer, { x: event.clientX, y: event.clientY })) return;
		this.onPointer(event, true);
	};

	/**
	 * Shared pointer logic. `moved` is true when called for real pointer travel
	 * (as opposed to entering a child element), which is what the stillness rule
	 * keys off.
	 */
	private onPointer(event: MouseEvent, moved: boolean): void {
		const settings = this.settings();
		if (!settings.enabled) return;
		const target = asElement(event.target);
		if (!target) return;
		this.lastPointer = { x: event.clientX, y: event.clientY };

		if (this.active?.contains(target)) {
			this.cancelHide();
			return;
		}
		// A pinned card is the user's reading spot; other links do not steal it.
		if (this.pinned) return;

		const url = this.resolveUrl(target, event);
		if (!url) {
			this.cancelShow();
			this.pending = null;
			this.syncListeners();
			if (this.currentUrl) this.scheduleHide();
			return;
		}

		this.cancelHide();
		if (url === this.currentUrl) {
			this.cancelShow();
			this.pending = null;
			this.syncListeners();
			return;
		}

		if (this.pending?.url === url) {
			this.pending.target = target;
			this.pending.event = event;
			if (moved && settings.requireStillPointer && this.showTimer !== null) this.startShowTimer();
			return;
		}

		this.cancelShow();
		this.pending = { url, target, event };
		this.syncListeners();
		if (modifierHeld(event, settings.triggerModifier, Platform.isMacOS)) this.startShowTimer();
	}

	private onMouseOut = (event: MouseEvent): void => {
		if (this.pinned) return;
		const to = event.relatedTarget;
		if (this.active?.contains(to)) return;
		const toEl = asElement(to);
		if (toEl && this.currentAnchor?.contains(toEl)) return;
		this.cancelShow();
		this.pending = null;
		this.syncListeners();
		if (this.currentUrl) this.scheduleHide();
	};

	private onKeyDown = (event: KeyboardEvent): void => {
		if (event.key === "Escape") {
			this.hideNow(true);
			return;
		}
		if (this.pinned) return;
		const { triggerModifier } = this.settings();
		if (isModifierKey(event.key, triggerModifier, Platform.isMacOS)) {
			// Pressing the trigger key while already resting on a link opens its card.
			if (!event.repeat && this.pending && this.showTimer === null) this.startShowTimer();
			return;
		}
		// Typing dismisses a card and cancels one that was about to open.
		if (!this.active?.isVisible) this.hideNow();
	};

	private onMouseDown = (event: MouseEvent): void => {
		if (this.pinned || this.active?.contains(event.target)) return;
		this.hideNow();
	};

	private onScroll = (): void => {
		if (!this.pinned) this.hideNow();
	};

	/**
	 * `Preview link under cursor` command. Opens the card pinned: without a
	 * pointer resting on the link there is nothing to keep it alive otherwise.
	 */
	previewAtCursor(editor: Editor): void {
		const cursor = editor.getCursor();
		const url = urlAtOffset(editor.getLine(cursor.line), cursor.ch);
		if (!url || isExcluded(url, this.settings().excludedDomains)) {
			new Notice(t("notice.noLink"));
			return;
		}
		if (this.currentUrl === url && this.active?.isVisible) {
			this.active.setPinned(true);
			return;
		}
		this.hideNow(true);
		const cm = editorViewOf(editor);
		const popover = this.popoverFor(cm?.dom.ownerDocument ?? activeDocument);
		popover.setPinned(true);
		void this.open(popover, url, null, cursorRect(editor, cm, cursor));
	}

	/** Open a pinned card for a URL next to an element (inline chip context menu). */
	previewElement(url: string, el: Element): void {
		this.hideNow(true);
		const popover = this.popoverFor(el.ownerDocument);
		popover.setPinned(true);
		void this.open(popover, url, el, el.getBoundingClientRect());
	}

	private startShowTimer(): void {
		this.cancelShow();
		this.showTimer = window.setTimeout(() => {
			this.showTimer = null;
			const pending = this.pending;
			this.pending = null;
			if (!pending) return;
			const popover = this.popoverFor(pending.target.ownerDocument);
			void this.open(popover, pending.url, pending.target, anchorRectFor(pending.target, pending.event));
		}, this.settings().hoverDelayMs);
	}

	private async open(popover: LinkPopover, url: string, anchor: Element | null, anchorRect: DOMRect): Promise<void> {
		if (this.active && this.active !== popover) this.active.hide();
		this.active = popover;
		this.currentUrl = url;
		this.currentAnchor = anchor;
		// A consumer token lets the service drop the fetch result when this card
		// closes before the request settles (rapid link sweeps): no cache write,
		// no notify, no persisted re-save. It never cancels the request itself —
		// the same in-flight fetch may still be serving prefetch or another window.
		if (this.fetchToken) this.service.abandon(this.fetchToken);
		const token: FetchConsumer = {};
		this.fetchToken = token;
		this.syncListeners();

		const cached = this.service.get(url);
		if (cached) {
			popover.show(anchorRect, toState(url, cached));
			// Old metadata shows at once; a refresh in the background replaces it when it lands.
			const fresh = await this.service.revalidate(url, token);
			if (fresh?.ok && this.currentUrl === url && this.active === popover) popover.update(toState(url, fresh));
			return;
		}

		popover.show(anchorRect, { kind: "loading", url });
		const result = await this.service.lookup(url, token);
		// The pointer may have moved on while we were fetching.
		if (this.currentUrl !== url || this.active !== popover) return;
		popover.update(toState(url, result));
	}

	/** Retry button on an error card: drop the cached failure and fetch again in place. */
	private async retry(popover: LinkPopover, url: string): Promise<void> {
		if (this.active !== popover || this.currentUrl !== url) return;
		popover.update({ kind: "loading", url });
		const result = await this.service.refresh(url);
		if (this.currentUrl !== url || this.active !== popover) return;
		popover.update(toState(url, result));
	}

	private scheduleHide(): void {
		if (this.hideTimer !== null) return;
		this.hideTimer = window.setTimeout(() => {
			this.hideTimer = null;
			this.hideNow();
		}, HIDE_DELAY_MS);
	}

	private cancelHide(): void {
		if (this.hideTimer !== null) {
			window.clearTimeout(this.hideTimer);
			this.hideTimer = null;
		}
	}

	private cancelShow(): void {
		if (this.showTimer !== null) {
			window.clearTimeout(this.showTimer);
			this.showTimer = null;
		}
	}

	/** Pinned cards only close on an explicit action (Esc, close button, command). */
	private hideNow = (force = false): void => {
		if (this.pinned && !force) return;
		this.cancelShow();
		this.cancelHide();
		this.pending = null;
		this.currentUrl = null;
		this.currentAnchor = null;
		if (this.fetchToken) {
			this.service.abandon(this.fetchToken);
			this.fetchToken = null;
		}
		this.active?.hide();
		this.active = null;
		this.syncListeners();
	};

	private destroy(): void {
		this.hideNow(true);
		for (const doc of [...this.bindings.keys()]) this.unbindWindow(doc);
	}
}

function toState(url: string, result: MetadataResult): PopoverState {
	return result.ok ? { kind: "ready", meta: result.meta } : { kind: "error", url, error: result.error, errorKind: result.kind };
}

/** `editor.cm` is the CM6 EditorView; not in the public typings but stable since 1.0. */
function editorViewOf(editor: Editor): EditorView | null {
	return (editor as unknown as { cm?: EditorView }).cm ?? null;
}

/** Where the caret is on screen, so a keyboard-opened card appears next to it. */
function cursorRect(editor: Editor, cm: EditorView | null, cursor: { line: number; ch: number }): DOMRect {
	const coords = cm?.coordsAtPos(editor.posToOffset(cursor));
	if (coords) return new DOMRect(coords.left, coords.top, 1, coords.bottom - coords.top);
	// Not rendered (very long document, folded region): fall back to the viewport centre.
	const win = cm?.dom.win ?? activeWindow;
	return new DOMRect(win.innerWidth / 2, win.innerHeight / 3, 1, 20);
}

/**
 * Anchor the card to the hovered element when it is link-sized; for editor lines
 * (whose element is the whole `.cm-line`) anchor to the pointer instead.
 */
function anchorRectFor(target: Element, event: MouseEvent): DOMRect {
	const anchor = target.closest("a, .lpk-chip, .canvas-node") ?? target;
	const rect = anchor.getBoundingClientRect();
	if (rect.width > 0 && rect.width < 600 && rect.height < 200) return rect;
	return new DOMRect(event.clientX, event.clientY - 10, 1, 20);
}
