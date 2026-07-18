import { describe, expect, it } from "vitest";
import { parseMarkdown, renderMarkdownDoc } from "../../src/crdt/markdown-schema.ts";
import { recreateTransform } from "../../src/crdt/recreate-transform.ts";

describe("recreateTransform: unit", () => {
  it("produces a doc equal to endDoc for a simple paragraph edit", () => {
    const startDoc = parseMarkdown("Hello world.");
    const endDoc = parseMarkdown("Hello there, world.");

    const tr = recreateTransform(startDoc, endDoc);

    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("produces zero steps for identical docs", () => {
    const doc = parseMarkdown("Same content.");
    const tr = recreateTransform(doc, doc.copy(doc.content));
    expect(tr.steps.length).toBe(0);
  });

  it("handles insertion at the very start", () => {
    const startDoc = parseMarkdown("World.");
    const endDoc = parseMarkdown("Hello, World.");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("handles insertion at the very end", () => {
    const startDoc = parseMarkdown("Hello.");
    const endDoc = parseMarkdown("Hello. Goodbye.");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("handles complete replacement of all content", () => {
    const startDoc = parseMarkdown("Original content entirely.");
    const endDoc = parseMarkdown("# A totally different heading\n\nWith a paragraph.");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("handles clearing all content down to empty", () => {
    const startDoc = parseMarkdown("Some content.");
    const endDoc = parseMarkdown("");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("handles growing from empty", () => {
    const startDoc = parseMarkdown("");
    const endDoc = parseMarkdown("New content.");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("handles structural changes (paragraph -> list)", () => {
    const startDoc = parseMarkdown("Just a paragraph.");
    const endDoc = parseMarkdown("* Item one\n* Item two");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("handles an edit nested inside a list item", () => {
    const startDoc = parseMarkdown("* Item one\n* Item two\n* Item three");
    const endDoc = parseMarkdown("* Item one\n* Item two EDITED\n* Item three");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("handles an edit inside a table cell", () => {
    const md = (cell: string) => `| A | B |\n| --- | --- |\n| a1 | ${cell} |\n`;
    const startDoc = parseMarkdown(md("b1"));
    const endDoc = parseMarkdown(md("b1-edited"));
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
  });

  it("preserves an opaque frontmatter block through a body edit", () => {
    const fm = "---\ntitle: X\n---\n\n";
    const startDoc = parseMarkdown(fm + "Body one.");
    const endDoc = parseMarkdown(fm + "Body one EDITED.");
    const tr = recreateTransform(startDoc, endDoc);
    expect(tr.doc.eq(endDoc)).toBe(true);
    expect(renderMarkdownDoc(tr.doc)).toContain("title: X");
  });
});

describe("recreateTransform: property-based / fuzz", () => {
  // Deterministic PRNG so failures are reproducible without external deps.
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const WORD_BANK = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];

  function randomParagraph(rand: () => number, minWords = 3, maxWords = 10): string {
    const count = minWords + Math.floor(rand() * (maxWords - minWords));
    const words: string[] = [];
    for (let i = 0; i < count; i++) {
      words.push(WORD_BANK[Math.floor(rand() * WORD_BANK.length)]!);
    }
    return words.join(" ") + ".";
  }

  function randomDoc(rand: () => number, paragraphCount = 4): string {
    const paragraphs: string[] = [];
    for (let i = 0; i < paragraphCount; i++) {
      const kind = rand();
      if (kind < 0.15) {
        paragraphs.push("# " + randomParagraph(rand, 2, 5));
      } else if (kind < 0.3) {
        paragraphs.push(
          Array.from({ length: 3 }, () => "* " + randomParagraph(rand, 2, 4)).join("\n"),
        );
      } else {
        paragraphs.push(randomParagraph(rand));
      }
    }
    return paragraphs.join("\n\n");
  }

  function mutate(rand: () => number, source: string): string {
    const paragraphs = source.split("\n\n");
    if (paragraphs.length === 0) return randomParagraph(rand);
    const idx = Math.floor(rand() * paragraphs.length);
    const op = rand();
    if (op < 0.34) {
      paragraphs[idx] = randomParagraph(rand);
    } else if (op < 0.67) {
      paragraphs.splice(idx, 0, randomParagraph(rand));
    } else {
      paragraphs.splice(idx, 1);
    }
    return paragraphs.join("\n\n");
  }

  const RUNS = 60;

  it(`recreateTransform always produces a schema-valid doc equal to the target, across ${RUNS} randomized cases`, () => {
    for (let run = 0; run < RUNS; run++) {
      const rand = mulberry32(run + 1);
      const startMarkdown = randomDoc(rand);
      const endMarkdown = mutate(rand, startMarkdown);

      const startDoc = parseMarkdown(startMarkdown);
      const endDoc = parseMarkdown(endMarkdown);

      const tr = recreateTransform(startDoc, endDoc);

      expect(tr.doc.eq(endDoc), `run ${run}: result should equal target doc`).toBe(true);
      expect(() => tr.doc.check(), `run ${run}: result should be schema-valid`).not.toThrow();
    }
  });
});
