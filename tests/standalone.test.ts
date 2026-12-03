import { describe, expect, it } from "vitest";
import { isOwnParagraph, plainLinkText, standaloneUrl } from "../src/cards/standalone";

describe("standaloneUrl", () => {
	it("accepts a bare URL or an autolink alone on the line", () => {
		expect(standaloneUrl("https://example.com/a")).toEqual({ url: "https://example.com/a", start: 0, end: 21 });
		expect(standaloneUrl("  https://example.com/a  ")?.start).toBe(2);
		expect(standaloneUrl("<https://example.com/a>")).toEqual({ url: "https://example.com/a", start: 1, end: 22 });
	});

	it("rejects anything else on the line", () => {
		expect(standaloneUrl("see https://example.com/a")).toBeNull();
		expect(standaloneUrl("- https://example.com/a")).toBeNull();
		expect(standaloneUrl("> https://example.com/a")).toBeNull();
		expect(standaloneUrl("| https://example.com/a |")).toBeNull();
		expect(standaloneUrl("[a](https://example.com/a)")).toBeNull();
		expect(standaloneUrl("<https://example.com/a")).toBeNull();
		expect(standaloneUrl("    https://example.com/a")).toBeNull();
		expect(standaloneUrl("ftp://example.com/a")).toBeNull();
		expect(standaloneUrl("")).toBeNull();
	});
});

describe("standaloneUrl with text links", () => {
	const on = { textLinks: true };

	it("ignores [text](url) unless asked", () => {
		expect(standaloneUrl("[Example](https://example.com/a)")).toBeNull();
	});

	it("accepts [text](url) alone on the line, with offsets of the URL", () => {
		expect(standaloneUrl("[Example](https://example.com/a)", on)).toEqual({
			url: "https://example.com/a",
			start: 10,
			end: 31,
			label: "Example",
		});
		const indented = standaloneUrl("  [派早报：Anthropic](https://sspai.com/post/119766)  ", on);
		expect(indented?.url).toBe("https://sspai.com/post/119766");
		expect(indented?.label).toBe("派早报：Anthropic");
		expect("  [派早报：Anthropic](https://sspai.com/post/119766)  ".slice(indented!.start, indented!.end)).toBe(
			"https://sspai.com/post/119766",
		);
	});

	it("keeps parentheses that belong to the URL", () => {
		expect(standaloneUrl("[Foo](https://en.wikipedia.org/wiki/Foo_(bar))", on)?.url).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
	});

	it("allows nested brackets and empty text", () => {
		expect(standaloneUrl("[a [b] c](https://example.com)", on)?.label).toBe("a [b] c");
		expect(standaloneUrl("[](https://example.com)", on)?.label).toBe("");
	});

	it("rejects list items, quotes, images, badges and two links on a line", () => {
		expect(standaloneUrl("- [a](https://example.com)", on)).toBeNull();
		expect(standaloneUrl("1. [a](https://example.com)", on)).toBeNull();
		expect(standaloneUrl("> [a](https://example.com)", on)).toBeNull();
		expect(standaloneUrl("![a](https://example.com/x.png)", on)).toBeNull();
		expect(standaloneUrl("[![badge](https://img.shields.io/x.svg)](https://example.com)", on)).toBeNull();
		expect(standaloneUrl("[a](https://a.com) [b](https://b.com)", on)).toBeNull();
		expect(standaloneUrl("[a](https://a.com) and more", on)).toBeNull();
		expect(standaloneUrl("see [a](https://a.com)", on)).toBeNull();
	});

	it("rejects titles, angle-bracket targets, internal links and deep indents", () => {
		expect(standaloneUrl('[a](https://example.com "Title")', on)).toBeNull();
		expect(standaloneUrl("[a](<https://example.com>)", on)).toBeNull();
		expect(standaloneUrl("[a](Some note.md)", on)).toBeNull();
		expect(standaloneUrl("[a](obsidian://open?vault=x)", on)).toBeNull();
		expect(standaloneUrl("    [a](https://example.com)", on)).toBeNull();
		expect(standaloneUrl("[a][ref]", on)).toBeNull();
	});
});

describe("plainLinkText", () => {
	it("drops emphasis, code and escapes but keeps snake_case", () => {
		expect(plainLinkText("**Bold** and *it* and `code`")).toBe("Bold and it and code");
		expect(plainLinkText("~~old~~ ==new==")).toBe("old new");
		expect(plainLinkText("a \[b\] c")).toBe("a [b] c");
		expect(plainLinkText("snake_case_name")).toBe("snake_case_name");
	});
});

describe("isOwnParagraph", () => {
	it("needs blank lines, headings or the document edge around it", () => {
		expect(isOwnParagraph(undefined, undefined)).toBe(true);
		expect(isOwnParagraph("", "")).toBe(true);
		expect(isOwnParagraph("## Links", "")).toBe(true);
		expect(isOwnParagraph("---", "# Next")).toBe(true);
	});

	it("is false when the URL continues a paragraph or a list", () => {
		expect(isOwnParagraph("Some text", "")).toBe(false);
		expect(isOwnParagraph("", "more text")).toBe(false);
		expect(isOwnParagraph("- item", "")).toBe(false);
	});
});
