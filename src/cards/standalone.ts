import { isHttpUrl } from "../inline/classify";

/**
 * A URL alone on its line: optional `<...>` autolink brackets, at most three
 * spaces of indent (four would make it an indented code block), nothing else.
 */
const STANDALONE_RE = /^ {0,3}(<)?(https?:\/\/[^\s<>]+)(>)?[ \t]*$/i;

/** `[text](url)` alone on its line, same indent rule. The text is checked separately. */
const TEXT_LINK_RE = /^( {0,3})\[(.*)\]\((https?:\/\/[^\s<>]+)\)[ \t]*$/i;

export interface StandaloneLink {
	url: string;
	/** Offsets of the URL itself within the line, brackets excluded. */
	start: number;
	end: number;
	/** The author's text for a `[text](url)` link, markup removed; absent for a bare URL. */
	label?: string;
}

/**
 * The link text of `[text](url)` as it reads on screen. Only the markup an
 * author is likely to put in a link title is removed; a single `_` stays,
 * since snake_case words are more common than underscore emphasis.
 */
export function plainLinkText(text: string): string {
	return text
		.replace(/\\([\\`*_{}[\]()#+\-.!~=|<>])/g, "$1")
		.replace(/\*\*|__|~~|==|`/g, "")
		.replace(/\*/g, "")
		.trim();
}

/**
 * Brackets in the text must balance, so `[a] b [c](url)` (two things on the
 * line) is not read as one link. Escaped brackets do not count.
 */
function balanced(text: string): boolean {
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "\\") i++;
		else if (ch === "[") depth++;
		else if (ch === "]" && --depth < 0) return false;
	}
	return depth === 0;
}

/**
 * The link on a line that holds nothing else. With `textLinks`, `[text](url)`
 * counts too, except image links and links wrapping an image (badges), whose
 * text is not something a card can show.
 */
export function standaloneUrl(lineText: string, options: { textLinks?: boolean } = {}): StandaloneLink | null {
	const match = STANDALONE_RE.exec(lineText);
	if (match) {
		const [, open, url, close] = match;
		if (Boolean(open) !== Boolean(close) || !isHttpUrl(url)) return null;
		const start = lineText.indexOf(url);
		return { url, start, end: start + url.length };
	}
	if (!options.textLinks) return null;
	const link = TEXT_LINK_RE.exec(lineText);
	if (!link) return null;
	const [, indent, text, url] = link;
	if (!isHttpUrl(url) || !balanced(text) || /!\[|\]\(/.test(text)) return null;
	const start = indent.length + text.length + 3;
	return { url, start, end: start + url.length, label: plainLinkText(text) };
}

const HEADING_RE = /^ {0,3}#{1,6}(\s|$)/;
const RULE_RE = /^ {0,3}([-*_])( *\1){2,} *$/;

function isBoundary(line: string | undefined): boolean {
	return line === undefined || line.trim() === "" || HEADING_RE.test(line) || RULE_RE.test(line);
}

/**
 * Whether the line is its own paragraph, so Live Preview agrees with Reading
 * view: a URL directly under a line of text is part of that paragraph there.
 */
export function isOwnParagraph(previous: string | undefined, next: string | undefined): boolean {
	return isBoundary(previous) && (next === undefined || next.trim() === "" || HEADING_RE.test(next));
}
