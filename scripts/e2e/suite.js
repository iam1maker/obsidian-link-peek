// Link Peek end-to-end suite. Runs inside a live Obsidian window: scripts/e2e/run.mjs
// has Obsidian read and evaluate this file, then polls `window.__lpkE2E` for the report.
//
// Safe for a real vault: fixture notes live under a temporary name and are deleted
// afterwards, links use the reserved `.test` TLD and are seeded straight into the
// cache (no network), and the user's settings are restored at the end.
(async () => {
	const FOLDER = window.__lpkE2EFolder ?? "";
	if (window.__lpkE2E && !window.__lpkE2E.done) return; // another run owns the vault right now
	const state = { done: false, results: [], error: null };
	window.__lpkE2E = state;

	const plugin = app.plugins.plugins["link-peek"];
	if (!plugin) {
		state.error = "Link Peek is not enabled in this vault";
		state.done = true;
		return;
	}

	const BASE = "https://lpk-e2e.test";
	const PAGES = { alpha: "Alpha page", beta: "Beta page", gamma: "Gamma page", delta: "Delta page" };
	const url = (slug) => `${BASE}/${slug}`;
	const PDF = `${BASE}/files/report.pdf`;
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const prefix = FOLDER ? `${FOLDER.replace(/\/$/, "")}/` : "";
	const paths = {
		main: `${prefix}Link Peek e2e fixture.md`,
		optOut: `${prefix}Link Peek e2e opt-out.md`,
		cards: `${prefix}Link Peek e2e cards.md`,
		textCards: `${prefix}Link Peek e2e text cards.md`,
	};
	const UNREACHABLE = `${BASE}/unreachable`;

	const FIXTURE = [
		`bare: ${url("alpha")}`,
		"",
		"list:",
		`- ${url("beta")}`,
		"",
		"> [!note]",
		`> ${url("gamma")}`,
		"",
		`text: [Delta text](${url("delta")})`,
		"",
		`code: \`${url("alpha")}\``,
		"",
		`comment: %% ${url("alpha")} %%`,
		"",
		`uncached: ${url("uncached")}`,
		"",
		`file: ${PDF}`,
		"",
		"end",
	].join("\n");
	const OPT_OUT = ["---", "link-peek: off", "---", "", `bare: ${url("alpha")}`, ""].join("\n");
	// Cards: alpha and delta stand alone; beta continues a paragraph, gamma is a list item,
	// the fenced one is code.
	const CARDS = [
		"Intro paragraph.",
		"",
		url("alpha"),
		"",
		url("beta"),
		"continues the paragraph",
		"",
		`- ${url("gamma")}`,
		"",
		`<${url("delta")}>`,
		"",
		"```",
		url("alpha"),
		"```",
		"",
		"end",
	].join("\n");
	// Text-link cards: only the first link stands alone; the list item, the badge and the
	// two-links line stay links. Its card is titled with the link text, markup removed.
	const TEXT_CARDS = [
		"Intro paragraph.",
		"",
		`[Alpha **bold** text](${url("alpha")})`,
		"",
		`- [Beta in a list](${url("beta")})`,
		"",
		`[![badge](${BASE}/badge.svg)](${url("gamma")})`,
		"",
		`[Delta one](${url("delta")}) [Alpha again](${url("alpha")})`,
		"",
		"end",
	].join("\n");
	const TEXT_TITLE = "Alpha bold text";
	const cardsIn = (root) => [...root.querySelectorAll(".lpk-card")].filter((card) => card.offsetParent !== null);
	const cardTitles = (root) => cardsIn(root).map((card) => card.querySelector(".lpk-card-title")?.textContent);

	const assert = (condition, message) => {
		if (!condition) throw new Error(message);
	};
	const sameSet = (actual, expected, what) =>
		assert(
			JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort()),
			`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
		);
	const waitFor = async (check, what, timeoutMs = 3000) => {
		const start = performance.now();
		for (;;) {
			const value = check();
			if (value) return value;
			if (performance.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
			await sleep(50);
		}
	};

	// Editor widgets are `.lpk-chip`; rendered blocks inside the editor (callouts, tables) are anchors.
	const chipsIn = (root) => [...root.querySelectorAll(".cm-content .lpk-chip, .cm-content a.lpk-chip-anchor")];
	const hrefOf = (el) => el.dataset.href ?? el.getAttribute("href");
	const chipTitles = (root) => chipsIn(root).map((chip) => chip.textContent);
	const visibleCard = (doc) => [...doc.querySelectorAll(".lpk-popover")].find((el) => el.isShown());

	async function openNote(path, leaf = app.workspace.getLeaf("tab")) {
		await leaf.openFile(app.vault.getFileByPath(path));
		// Background tabs hold a deferred placeholder view until they are shown.
		await app.workspace.revealLeaf(leaf);
		await leaf.loadIfDeferred?.();
		await waitFor(() => leaf.view?.editor, "the editor to load");
		await setMode(leaf, "live");
		return leaf;
	}
	async function show(leaf) {
		await app.workspace.revealLeaf(leaf);
		app.workspace.setActiveLeaf(leaf, { focus: false });
		await sleep(200);
	}
	async function setMode(leaf, mode) {
		const current = leaf.view.getState();
		const next =
			mode === "reading" ? { mode: "preview" } : { mode: "source", source: mode === "source" };
		await leaf.view.setState({ ...current, ...next }, { history: false });
		await sleep(400);
	}

	// ---- setup -----------------------------------------------------------------
	const remote = require("@electron/remote");
	const webContents = remote.getCurrentWebContents();
	webContents.setBackgroundThrottling(false);
	const savedSettings = { ...plugin.settings };
	const leaves = [];
	const seeded = [...Object.keys(PAGES).map(url), PDF, UNREACHABLE];

	try {
		for (const [slug, title] of Object.entries(PAGES)) {
			plugin.cache.set(url(slug), {
				ok: true,
				meta: { url: url(slug), title, description: `${title} description`, image: null, favicon: null, siteName: "lpk-e2e.test", contentType: "text/html" },
			});
		}
		Object.assign(plugin.settings, {
			enabled: true,
			hoverDelayMs: 100,
			triggerModifier: "none",
			requireStillPointer: true,
			inlineTitles: "cached",
			inlineFavicons: false,
			compactCards: false,
			showImages: true,
			blockCards: "off",
			cardTextLinks: false,
		});
		await plugin.saveSettings();

		for (const [key, content] of [["main", FIXTURE], ["optOut", OPT_OUT], ["cards", CARDS], ["textCards", TEXT_CARDS]]) {
			const existing = app.vault.getFileByPath(paths[key]);
			if (existing) await app.vault.modify(existing, content);
			else await app.vault.create(paths[key], content);
		}
		await sleep(300);

		const tests = [];
		const test = (name, fn) => tests.push({ name, fn });

		// ---- tests -----------------------------------------------------------------
		test("Live Preview shows titles for cached bare URLs only", async () => {
			const leaf = await openNote(paths.main);
			leaves.push(leaf);
			leaf.view.editor.setCursor({ line: FIXTURE.split("\n").length - 1, ch: 0 });
			const titles = await waitFor(() => {
				const found = chipTitles(leaf.view.containerEl);
				return found.length >= 3 && found;
			}, "three chips");
			sameSet(titles, [PAGES.alpha, PAGES.beta, PAGES.gamma], "chip titles");
		});

		test("caret on a URL brings the raw URL back", async () => {
			const leaf = leaves[0];
			await show(leaf);
			const editor = leaf.view.editor;
			editor.setCursor({ line: 0, ch: 10 });
			await waitFor(() => !chipsIn(leaf.view.containerEl).some((c) => hrefOf(c) === url("alpha")), "alpha to reveal");
			editor.setCursor({ line: FIXTURE.split("\n").length - 1, ch: 0 });
			await waitFor(() => chipsIn(leaf.view.containerEl).some((c) => hrefOf(c) === url("alpha")), "alpha chip to return");
		});

		test("Source mode shows raw Markdown", async () => {
			const leaf = leaves[0];
			await show(leaf);
			await setMode(leaf, "source");
			assert(chipsIn(leaf.view.containerEl).length === 0, "chips found in Source mode");
			await setMode(leaf, "live");
		});

		test("Reading view shows titles and keeps link text", async () => {
			const leaf = leaves[0];
			await show(leaf);
			await setMode(leaf, "reading");
			const view = leaf.view.containerEl.querySelector(".markdown-reading-view");
			const anchors = await waitFor(() => {
				const found = [...view.querySelectorAll("a.lpk-chip-anchor")];
				return found.length >= 3 && found;
			}, "three reading-view chips").catch((error) => {
				const links = [...view.querySelectorAll("a.external-link")].map((a) => `${a.textContent}${a.dataset.lpk ? "*" : ""}`);
				throw new Error(`${error.message}; links: ${JSON.stringify(links)}; mode: ${leaf.view.getMode()}`);
			});
			sameSet(anchors.map((a) => a.textContent), [PAGES.alpha, PAGES.beta, PAGES.gamma], "reading titles");
			const delta = [...view.querySelectorAll("a.external-link")].find((a) => a.getAttribute("href") === url("delta"));
			assert(delta && delta.textContent === "Delta text", "text link lost its text");
			await setMode(leaf, "live");
		});

		test("link-peek: off in properties turns titles off for that note", async () => {
			const leaf = await openNote(paths.optOut);
			leaves.push(leaf);
			await sleep(600);
			assert(chipsIn(leaf.view.containerEl).length === 0, "chips found in an opted-out note");
		});

		test("turning inline titles off restores every URL", async () => {
			const leaf = leaves[0];
			await show(leaf);
			plugin.settings.inlineTitles = "off";
			await plugin.saveSettings();
			await waitFor(() => chipsIn(leaf.view.containerEl).length === 0, "chips to disappear");
			plugin.settings.inlineTitles = "cached";
			await plugin.saveSettings();
			await waitFor(() => chipsIn(leaf.view.containerEl).length >= 3, "chips to come back");
		});

		test("hovering a title opens the card, Escape closes it", async () => {
			const leaf = leaves[0];
			await show(leaf);
			const chip = chipsIn(leaf.view.containerEl).find((c) => hrefOf(c) === url("alpha"));
			const rect = chip.getBoundingClientRect();
			const at = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, bubbles: true };
			chip.dispatchEvent(new MouseEvent("mouseover", at));
			chip.dispatchEvent(new MouseEvent("mousemove", at));
			const card = await waitFor(() => visibleCard(document), "card to open");
			assert(card.querySelector(".lpk-title")?.textContent === PAGES.alpha, "card shows the wrong title");
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			await waitFor(() => !visibleCard(document), "card to close");
		});

		test("file links are named, not downloaded", async () => {
			const start = performance.now();
			const result = await plugin.service.lookup(PDF);
			const elapsed = performance.now() - start;
			assert(result.ok && result.meta.fileKind === "pdf", `expected a pdf file result, got ${JSON.stringify(result)}`);
			assert(result.meta.title === "report.pdf", `title was ${result.meta.title}`);
			assert(elapsed < 50, `lookup took ${Math.round(elapsed)} ms, as if it downloaded`);
			const leaf = leaves[0];
			await show(leaf);
			const chip = await waitFor(() => chipsIn(leaf.view.containerEl).find((c) => hrefOf(c) === PDF), "file chip");
			plugin.debug.hover.previewElement(PDF, chip);
			const card = await waitFor(() => visibleCard(document), "file card");
			assert(card.querySelector(".lpk-file"), "file card has no file row");
			card.querySelector(".lpk-close")?.click();
			await waitFor(() => !visibleCard(document), "file card to close");
		});

		test("pop-out windows render titles in their own document", async () => {
			const leaf = app.workspace.openPopoutLeaf({ size: { width: 700, height: 600 } });
			leaves.push(leaf);
			await openNote(paths.main, leaf);
			const doc = leaf.view.containerEl.ownerDocument;
			assert(doc !== document, "leaf did not open in a pop-out");
			const chips = await waitFor(() => {
				const found = chipsIn(leaf.view.containerEl);
				return found.length >= 3 && found;
			}, "chips in the pop-out");
			assert(chips.every((c) => c.ownerDocument === doc), "chip created in the wrong document");
		});

		test("stale cache entries keep their title and survive a failed refresh", async () => {
			const leaf = leaves[0];
			await show(leaf);
			// Age alpha past the TTL; the refresh hits the unresolvable .test host and fails.
			const entry = plugin.cache.entries.get(url("alpha"));
			entry.fetchedAt -= (plugin.settings.cacheTtlDays + 1) * 24 * 60 * 60 * 1000;
			assert(plugin.cache.isStale(url("alpha")), "entry did not turn stale");
			const fresh = await plugin.service.revalidate(url("alpha"));
			assert(fresh && fresh.ok && fresh.meta.title === PAGES.alpha, `stale entry lost: ${JSON.stringify(fresh)}`);
			plugin.service.emit();
			await sleep(300);
			assert(chipsIn(leaf.view.containerEl).some((c) => hrefOf(c) === url("alpha")), "stale title disappeared");
		});

		test("standalone URL lines become cards in Live Preview", async () => {
			plugin.settings.blockCards = "cached";
			await plugin.saveSettings();
			const leaf = await openNote(paths.cards);
			leaves.push(leaf);
			leaf.view.editor.setCursor({ line: CARDS.split("\n").length - 1, ch: 0 });
			const titles = await waitFor(() => {
				const found = cardTitles(leaf.view.containerEl);
				return found.length >= 2 && found;
			}, "two cards");
			sameSet(titles, [PAGES.alpha, PAGES.delta], "card titles");
			const chips = chipsIn(leaf.view.containerEl).map(hrefOf);
			assert(chips.includes(url("beta")) && chips.includes(url("gamma")), `beta and gamma should stay inline: ${chips}`);
			assert(!chips.includes(url("alpha")), "a carded line also got an inline title");
		});

		test("caret on a card line brings the URL back", async () => {
			const leaf = leaves[leaves.length - 1];
			await show(leaf);
			leaf.view.editor.setCursor({ line: 2, ch: 0 });
			await waitFor(() => !cardTitles(leaf.view.containerEl).includes(PAGES.alpha), "alpha card to reveal");
			leaf.view.editor.setCursor({ line: CARDS.split("\n").length - 1, ch: 0 });
			await waitFor(() => cardTitles(leaf.view.containerEl).includes(PAGES.alpha), "alpha card to return");
		});

		test("hovering a card does not open a hover card on top of it", async () => {
			const leaf = leaves[leaves.length - 1];
			await show(leaf);
			const card = await waitFor(() => cardsIn(leaf.view.containerEl)[0], "a card");
			const rect = card.getBoundingClientRect();
			const at = { clientX: rect.left + rect.width / 3, clientY: rect.top + rect.height / 2, bubbles: true };
			card.dispatchEvent(new MouseEvent("mouseover", at));
			card.dispatchEvent(new MouseEvent("mousemove", at));
			await sleep(plugin.settings.hoverDelayMs + 400);
			assert(!visibleCard(document), "a hover card opened over a link card");
		});

		test("Reading view draws the same cards", async () => {
			const leaf = leaves[leaves.length - 1];
			await show(leaf);
			await setMode(leaf, "reading");
			const view = leaf.view.containerEl.querySelector(".markdown-reading-view");
			const titles = await waitFor(() => {
				const found = cardTitles(view);
				return found.length >= 2 && found;
			}, "two reading-view cards");
			sameSet(titles, [PAGES.alpha, PAGES.delta], "reading card titles");
			await setMode(leaf, "live");
		});

		test("fetch mode holds a placeholder, then falls back to the URL on failure", async () => {
			const leaf = leaves[leaves.length - 1];
			await show(leaf);
			const editor = leaf.view.editor;
			const last = editor.lineCount() - 1;
			editor.replaceRange(`\n\n${UNREACHABLE}\n`, { line: last, ch: editor.getLine(last).length });
			editor.setCursor({ line: 0, ch: 0 });
			plugin.settings.blockCards = "fetch";
			await plugin.saveSettings();
			await waitFor(() => leaf.view.containerEl.querySelector(".lpk-card.is-loading"), "a loading card");
			await waitFor(() => !leaf.view.containerEl.querySelector(".lpk-card.is-loading"), "the failed card to go", 15000);
			const plain = [...leaf.view.containerEl.querySelectorAll(".cm-line")].some((line) => line.textContent.includes(UNREACHABLE));
			assert(plain, "the URL did not come back as text");
			plugin.settings.blockCards = "cached";
			await plugin.saveSettings();
		});

		test("turning cards off leaves inline titles", async () => {
			const leaf = leaves[leaves.length - 1];
			await show(leaf);
			plugin.settings.blockCards = "off";
			await plugin.saveSettings();
			await waitFor(() => cardsIn(leaf.view.containerEl).length === 0, "cards to disappear");
			await waitFor(() => chipsIn(leaf.view.containerEl).some((c) => hrefOf(c) === url("alpha")), "alpha to fall back to a title");
		});

		let textLeaf = null;
		test("text links alone on a line stay links until their toggle is on", async () => {
			plugin.settings.blockCards = "cached";
			plugin.settings.cardTextLinks = false;
			await plugin.saveSettings();
			textLeaf = await openNote(paths.textCards);
			leaves.push(textLeaf);
			textLeaf.view.editor.setCursor({ line: TEXT_CARDS.split("\n").length - 1, ch: 0 });
			await sleep(600);
			assert(cardsIn(textLeaf.view.containerEl).length === 0, "a text link became a card with the toggle off");
		});

		test("with the toggle on, only the standalone text link becomes a card, titled with its text", async () => {
			await show(textLeaf);
			plugin.settings.cardTextLinks = true;
			await plugin.saveSettings();
			await waitFor(() => cardsIn(textLeaf.view.containerEl).length > 0, "a text-link card");
			await sleep(300);
			sameSet(cardTitles(textLeaf.view.containerEl), [TEXT_TITLE], "text card titles");
			const desc = cardsIn(textLeaf.view.containerEl)[0].querySelector(".lpk-card-desc")?.textContent;
			assert(desc === `${PAGES.alpha} description`, `card description was ${desc}`);
		});

		test("Alt-click on a text-link card puts the caret on its URL", async () => {
			await show(textLeaf);
			const card = await waitFor(() => cardsIn(textLeaf.view.containerEl)[0], "the text card");
			card.dispatchEvent(new MouseEvent("mousedown", { button: 0, altKey: true, bubbles: true }));
			const editor = textLeaf.view.editor;
			await waitFor(() => editor.getCursor().line === 2, "caret on the card line");
			const ch = editor.getCursor().ch;
			assert(ch === editor.getLine(2).indexOf(url("alpha")), `caret at ch ${ch}, not on the URL`);
			await waitFor(() => cardsIn(textLeaf.view.containerEl).length === 0, "the card to reveal its source");
			editor.setCursor({ line: TEXT_CARDS.split("\n").length - 1, ch: 0 });
			await waitFor(() => cardsIn(textLeaf.view.containerEl).length === 1, "the card to return");
		});

		test("Reading view draws the text-link card, and the toggle takes it away", async () => {
			await show(textLeaf);
			await setMode(textLeaf, "reading");
			const view = textLeaf.view.containerEl.querySelector(".markdown-reading-view");
			const titles = await waitFor(() => {
				const found = cardTitles(view);
				return found.length >= 1 && found;
			}, "a reading-view text card");
			sameSet(titles, [TEXT_TITLE], "reading text card titles");
			plugin.settings.cardTextLinks = false;
			await plugin.saveSettings();
			await waitFor(() => cardTitles(view).length === 0, "the reading-view text card to go");
			const link = [...view.querySelectorAll("a.external-link")].find((a) => a.getAttribute("href") === url("alpha"));
			assert(link && link.offsetParent !== null, "the text link did not come back");
			await setMode(textLeaf, "live");
		});

		// ---- run -------------------------------------------------------------------
		for (const { name, fn } of tests) {
			const start = performance.now();
			try {
				await fn();
				state.results.push({ name, ok: true, ms: Math.round(performance.now() - start) });
			} catch (error) {
				state.results.push({ name, ok: false, ms: Math.round(performance.now() - start), error: String(error?.message ?? error) });
			}
		}
	} catch (error) {
		state.error = String(error?.stack ?? error);
	} finally {
		// ---- cleanup ---------------------------------------------------------------
		for (const leaf of leaves.reverse()) leaf.detach();
		for (const path of Object.values(paths)) {
			const file = app.vault.getFileByPath(path);
			if (file) await app.vault.delete(file);
		}
		for (const link of seeded) plugin.cache.delete(link);
		Object.assign(plugin.settings, savedSettings);
		await plugin.saveSettings();
		webContents.setBackgroundThrottling(true);
		state.done = true;
	}
})();
