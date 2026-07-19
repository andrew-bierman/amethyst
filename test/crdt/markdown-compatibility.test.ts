import { describe, expect, it } from "vitest";
import { projectMarkdownForBrowser } from "../../src/crdt/browser-safe-markdown.ts";
import { parseMarkdown, renderMarkdownDoc } from "../../src/crdt/markdown-schema.ts";
import fixtures from "../fixtures/markdown-compatibility.json";

describe("Markdown compatibility fixtures", () => {
  for (const fixture of fixtures) {
    it(`${fixture.classification}: ${fixture.name}`, () => {
      const parsed = parseMarkdown(fixture.markdown);
      const canonical = renderMarkdownDoc(parsed);
      const reparsed = parseMarkdown(canonical);

      expect(() => parsed.check()).not.toThrow();
      expect(reparsed.eq(parsed)).toBe(true);

      if (fixture.classification === "opaque-preserved") {
        const opaqueRaw: string[] = [];
        parsed.descendants((node) => {
          if (node.type.name.startsWith("opaque_")) opaqueRaw.push(node.attrs.raw as string);
        });
        expect(opaqueRaw.length).toBeGreaterThan(0);
        for (const raw of opaqueRaw) expect(canonical).toContain(raw);
      }
    });
  }
});

describe("browser-safe Markdown projection", () => {
  it("keeps hostile canonical Markdown intact while making active browser constructs inert", () => {
    const canonical = [
      '<script>alert("xss")</script>',
      "",
      '<svg onload="alert(1)"><a href="javascript:alert(2)">x</a></svg>',
      "",
      '[click](javascript:alert("x"))',
      "",
      "[legacy transfer](ftp://example.com/file)",
      "",
      "![tracking](https://tracker.example/pixel.png)",
      "",
      "[safe](https://example.com) and [relative](/docs)",
    ].join("\n");

    const canonicalRoundTrip = renderMarkdownDoc(parseMarkdown(canonical));
    const preview = projectMarkdownForBrowser(canonicalRoundTrip);

    expect(canonicalRoundTrip).toContain('<script>alert("xss")</script>');
    expect(canonicalRoundTrip).toContain("javascript:");
    expect(canonicalRoundTrip).toContain("https://tracker.example/pixel.png");

    expect(preview.markdown).not.toContain("<script>");
    expect(preview.markdown).not.toContain("<svg");
    // markdown-it itself rejects javascript links into escaped literal text;
    // there is no active link token left for a renderer to follow.
    expect(preview.markdown).toContain('\\[click\\](javascript:alert("x"))');
    expect(preview.markdown).not.toContain("[legacy transfer](ftp://example.com/file)");
    expect(preview.markdown).not.toContain("https://tracker.example/pixel.png");
    expect(preview.markdown).toContain("\\[image: tracking\\]");
    expect(preview.markdown).toContain("[safe](https://example.com)");
    expect(preview.markdown).toContain("[relative](/docs)");
    expect(preview.warnings).toEqual(
      expect.arrayContaining(["raw_html_escaped", "unsafe_link_removed", "image_loading_disabled"]),
    );
  });

  it("blocks data URLs and event-handler image payloads without changing canonical input", () => {
    const canonical = '![payload](data:image/svg+xml,<svg onload="alert(1)"></svg>)';
    const preview = projectMarkdownForBrowser(canonical);

    expect(canonical).toContain("data:image/svg+xml");
    // The parser rejects this as an image and the projection escapes both
    // Markdown image syntax and nested HTML, leaving visible inert source.
    expect(preview.markdown).toContain("!\\[payload\\]");
    expect(preview.markdown).toContain("&lt;svg");
    expect(preview.markdown).not.toContain("<svg");
    expect(preview.warnings).toContain("raw_html_escaped");
  });
});
