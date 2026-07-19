import { describe, expect, it } from "vitest";
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import * as Y from "yjs";
import { markdownSchema, parseMarkdown, renderMarkdownDoc } from "../../src/crdt/markdown-schema.ts";
import { recreateTransform } from "../../src/crdt/recreate-transform.ts";
import {
  applyMarkdown,
  compactSectionDoc,
  createSectionDoc,
  diffSince,
  encodeSectionDoc,
  getBaseVersion,
  getLiveDoc,
  MarkdownConflictError,
  renderMarkdown,
} from "../../src/crdt/section-doc.ts";
import { isAtLeastAsRecentAs } from "../../src/crdt/state-vector.ts";

// ---------------------------------------------------------------------------
// Smoke test -- run FIRST, per the plan's Execution note. This validates the
// single highest-uncertainty risk in the whole plan: whether prosemirror-
// model/prosemirror-markdown/y-prosemirror (and prosemirror-view as an
// unused transitive import) actually work inside the Cloudflare Workers/
// workerd runtime under @cloudflare/vitest-pool-workers, not just Node.
// ---------------------------------------------------------------------------
describe("smoke: markdown -> ProseMirror -> Yjs -> ProseMirror -> markdown round-trip (workerd)", () => {
  it("round-trips a simple markdown string unchanged", () => {
    const original = "# Title\n\nSome **bold** and *italic* text with a [link](https://example.com).\n";

    const doc = parseMarkdown(original);
    expect(doc.type.name).toBe("doc");

    const ydoc = new Y.Doc({ gc: false });
    const fragment = ydoc.getXmlFragment("prosemirror");
    prosemirrorToYXmlFragment(doc, fragment);

    const roundTrippedDoc = yXmlFragmentToProseMirrorRootNode(fragment, markdownSchema);
    const roundTrippedMarkdown = renderMarkdownDoc(roundTrippedDoc);

    expect(roundTrippedDoc.eq(doc)).toBe(true);
    expect(roundTrippedMarkdown.trim()).toBe(original.trim());
  });
});

describe("section-doc: happy paths", () => {
  it("applying markdown to an empty section produces a matching doc", () => {
    const section = createSectionDoc("");
    const base = getBaseVersion(section);

    applyMarkdown(section, base, "Hello world.");

    expect(renderMarkdown(section).trim()).toBe("Hello world.");
  });

  it("two sequential non-conflicting appends converge to the concatenation", () => {
    const section = createSectionDoc("First paragraph.");
    const v0 = getBaseVersion(section);

    const { baseVersion: v1 } = applyMarkdown(section, v0, "First paragraph.\n\nSecond paragraph.");
    applyMarkdown(section, v1, "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.");

    const result = renderMarkdown(section);
    expect(result).toContain("First paragraph.");
    expect(result).toContain("Second paragraph.");
    expect(result).toContain("Third paragraph.");
  });
});

describe("section-doc: edge cases", () => {
  it("applying identical markdown twice (same base) produces no spurious operations", () => {
    const section = createSectionDoc("Stable content.");
    const base = getBaseVersion(section);

    applyMarkdown(section, base, "Stable content.");
    const afterFirst = renderMarkdown(section);
    const v1 = getBaseVersion(section);

    applyMarkdown(section, v1, "Stable content.");
    const afterSecond = renderMarkdown(section);

    expect(afterFirst.trim()).toBe("Stable content.");
    expect(afterSecond.trim()).toBe("Stable content.");
  });

  it("applying an empty string clears all content", () => {
    const section = createSectionDoc("Some content to remove.");
    const base = getBaseVersion(section);

    applyMarkdown(section, base, "");

    expect(renderMarkdown(section).trim()).toBe("");
  });
});

describe("section-doc: convergence (core proof, KTD3)", () => {
  it("two applyMarkdown calls anchored to the SAME base version, editing different paragraphs, both land regardless of order", () => {
    const baseMarkdown = "Alpha paragraph.\n\nBeta paragraph.";

    for (const order of ["A-then-B", "B-then-A"] as const) {
      const section = createSectionDoc(baseMarkdown);
      const base = getBaseVersion(section);

      const editA = "Alpha paragraph EDITED.\n\nBeta paragraph.";
      const editB = "Alpha paragraph.\n\nBeta paragraph EDITED.";

      if (order === "A-then-B") {
        applyMarkdown(section, base, editA);
        applyMarkdown(section, base, editB);
      } else {
        applyMarkdown(section, base, editB);
        applyMarkdown(section, base, editA);
      }

      const result = renderMarkdown(section);
      expect(result).toContain("Alpha paragraph EDITED.");
      expect(result).toContain("Beta paragraph EDITED.");

      const finalDoc = parseMarkdown(result);
      expect(() => finalDoc.check()).not.toThrow();
    }
  });

  it("regression guard: diffing against the LIVE current state (not the shared base) loses the first agent's change", () => {
    const baseMarkdown = "Alpha paragraph.\n\nBeta paragraph.";
    const editA = "Alpha paragraph EDITED.\n\nBeta paragraph.";
    const editB = "Alpha paragraph.\n\nBeta paragraph EDITED.";

    // Correct: both agents anchor their diff to the SAME base version they
    // actually read, even though A's write lands on the live doc first.
    const correctSection = createSectionDoc(baseMarkdown);
    const sharedBase = getBaseVersion(correctSection);
    applyMarkdown(correctSection, sharedBase, editA);
    applyMarkdown(correctSection, sharedBase, editB); // still anchored to sharedBase, not live
    const correctResult = renderMarkdown(correctSection);
    expect(correctResult).toContain("Alpha paragraph EDITED.");
    expect(correctResult).toContain("Beta paragraph EDITED.");

    // Naive (wrong) approach, reproduced directly per KTD3's own description
    // of the failure mode: B's diff is computed against `recreateTransform`
    // using the doc's CURRENT LIVE state as the "start" doc, instead of the
    // base B actually read. Since B's intended edit (editB) was authored
    // against the original content ("Alpha paragraph.\n\nBeta paragraph."),
    // and the live doc has since diverged (it now reads "Alpha paragraph
    // EDITED."), a diff of (liveDoc -> editB) sees A's insertion as
    // present-in-live-but-absent-from-B's-submission and deletes it --
    // exactly the bug KTD3 warns against.
    const naiveSection = createSectionDoc(baseMarkdown);
    const naiveBase = getBaseVersion(naiveSection);
    applyMarkdown(naiveSection, naiveBase, editA);
    const liveDocAfterA = getLiveDoc(naiveSection);
    const targetFromB = parseMarkdown(editB);
    const naiveTransform = recreateTransform(liveDocAfterA, targetFromB);
    expect(naiveTransform.doc.eq(targetFromB)).toBe(true);
    // Applying this "naive" transform to the live doc directly reproduces
    // exactly what a live-state-diffing (rather than base-anchored) version
    // of applyMarkdown would have done: it forces the live doc to become
    // exactly `editB`, silently discarding A's edit in the process.
    const naiveResult = renderMarkdownDoc(naiveTransform.doc);
    expect(naiveResult).not.toContain("Alpha paragraph EDITED.");
    expect(naiveResult).toContain("Beta paragraph EDITED.");
  });

  it("nested-structure convergence: edits inside a list item and a table cell both land", () => {
    const baseMarkdown = [
      "* Item one",
      "* Item two",
      "* Item three",
      "",
      "| A | B |",
      "| --- | --- |",
      "| a1 | b1 |",
      "| a2 | b2 |",
    ].join("\n");

    const section = createSectionDoc(baseMarkdown);
    const base = getBaseVersion(section);

    const editList = baseMarkdown.replace("Item two", "Item two EDITED");
    const editTable = baseMarkdown.replace("b2", "b2 EDITED");

    applyMarkdown(section, base, editList);
    applyMarkdown(section, base, editTable);

    const result = renderMarkdown(section);
    expect(result).toContain("Item two EDITED");
    expect(result).toContain("b2 EDITED");

    const finalDoc = parseMarkdown(result);
    expect(() => finalDoc.check()).not.toThrow();
  });

  it("rejects directly overlapping intent with actionable recovery and leaves the live document unchanged", () => {
    const section = createSectionDoc("The estimate is three days.");
    const sharedBase = getBaseVersion(section);

    applyMarkdown(section, sharedBase, "The estimate is five days.");
    const liveBeforeConflict = renderMarkdown(section);
    const versionBeforeConflict = getBaseVersion(section);

    let conflict: MarkdownConflictError | undefined;
    try {
      applyMarkdown(section, sharedBase, "The estimate is eight days.");
    } catch (error) {
      if (error instanceof MarkdownConflictError) conflict = error;
      else throw error;
    }

    expect(conflict).toBeInstanceOf(MarkdownConflictError);
    expect(conflict?.code).toBe("overlapping_changes");
    expect(conflict?.recovery).toBe("re_read_and_retry");
    expect(conflict?.currentMarkdown).toBe(liveBeforeConflict);
    expect(conflict?.currentBaseVersion).toEqual(versionBeforeConflict);
    expect(renderMarkdown(section)).toBe(liveBeforeConflict);
    expect(getBaseVersion(section)).toEqual(versionBeforeConflict);
  });

  it("preserves separated stale edits around a concurrent middle-block edit", () => {
    const section = createSectionDoc("Alpha baseline.\n\nMiddle baseline.\n\nOmega baseline.");
    const sharedBase = getBaseVersion(section);

    applyMarkdown(section, sharedBase, "Alpha baseline.\n\nMiddle CONCURRENT.\n\nOmega baseline.");
    const merged = applyMarkdown(
      section,
      sharedBase,
      "Alpha STALE-EDIT.\n\nMiddle baseline.\n\nOmega STALE-EDIT.",
    );

    expect(merged.markdown).toContain("Alpha STALE-EDIT.");
    expect(merged.markdown).toContain("Middle CONCURRENT.");
    expect(merged.markdown).toContain("Omega STALE-EDIT.");
  });

  it("treats identical concurrent intent as already satisfied", () => {
    const section = createSectionDoc("Original.");
    const sharedBase = getBaseVersion(section);
    const target = "Same replacement.";

    applyMarkdown(section, sharedBase, target);
    const result = applyMarkdown(section, sharedBase, target);

    expect(result.markdown).toBe(target);
    expect(renderMarkdown(section)).toBe(target);
  });

  it("an edit based on a version several updates behind the live doc still merges correctly", () => {
    const section = createSectionDoc("Line one.\n\nLine two.\n\nLine three.");
    const staleBase = getBaseVersion(section);

    // Simulate an agent going offline for 5 minutes: several other updates
    // land on the live doc while this agent's `baseVersion` stays fixed.
    let v = staleBase;
    ({ baseVersion: v } = applyMarkdown(section, v, "Line one UPDATED-1.\n\nLine two.\n\nLine three."));
    ({ baseVersion: v } = applyMarkdown(
      section,
      v,
      "Line one UPDATED-1.\n\nLine two UPDATED-2.\n\nLine three.",
    ));
    applyMarkdown(section, v, "Line one UPDATED-1.\n\nLine two UPDATED-2.\n\nLine three UPDATED-3.");

    // The offline agent reconnects and submits an edit anchored to its
    // original, now very stale, base version.
    const staleEdit = "Line one.\n\nLine two.\n\nLine three.\n\nLine four (offline addition).";
    applyMarkdown(section, staleBase, staleEdit);

    const result = renderMarkdown(section);
    expect(result).toContain("Line one UPDATED-1.");
    expect(result).toContain("Line two UPDATED-2.");
    expect(result).toContain("Line three UPDATED-3.");
    expect(result).toContain("Line four (offline addition).");
  });
});

describe("section-doc: import safety (opaque pass-through)", () => {
  it("round-trips YAML frontmatter verbatim", () => {
    const markdown = ["---", "title: Hello", "tags: [a, b]", "---", "", "Body paragraph."].join("\n");

    const section = createSectionDoc(markdown);
    const result = renderMarkdown(section);

    expect(result).toContain("title: Hello");
    expect(result).toContain("tags: [a, b]");
    expect(result).toContain("Body paragraph.");
  });

  it("round-trips a custom ::: container verbatim", () => {
    const markdown = [
      ":::note",
      "This is a custom container.",
      "With multiple lines.",
      ":::",
      "",
      "After.",
    ].join("\n");

    const section = createSectionDoc(markdown);
    const result = renderMarkdown(section);

    expect(result).toContain("This is a custom container.");
    expect(result).toContain("With multiple lines.");
    expect(result).toContain("After.");
  });

  it("round-trips unrecognized raw HTML verbatim", () => {
    const markdown = 'Before.\n\n<div class="widget" data-foo="bar">\n  <span>hi</span>\n</div>\n\nAfter.';

    const section = createSectionDoc(markdown);
    const result = renderMarkdown(section);

    expect(result).toContain('<div class="widget" data-foo="bar">');
    expect(result).toContain("<span>hi</span>");
    expect(result).toContain("Before.");
    expect(result).toContain("After.");
  });
});

describe("section-doc: GFM extensions", () => {
  it("round-trips a table with alignment", () => {
    const markdown = ["| Left | Center | Right |", "| :-- | :-: | --: |", "| a | b | c |"].join("\n");

    const section = createSectionDoc(markdown);
    const result = renderMarkdown(section);

    expect(result).toContain("Left");
    expect(result).toContain("Center");
    expect(result).toContain("Right");
    expect(result).toMatch(/:--.*:-:.*--:/);
  });

  it("round-trips strikethrough", () => {
    const section = createSectionDoc("Some ~~struck out~~ text.");
    expect(renderMarkdown(section)).toContain("~~struck out~~");
  });

  it("preserves an ordered list's explicit zero-based start (regression: 0 is falsy, not 'absent')", () => {
    const markdown = ["0. First item", "1. Second item", "2. Third item"].join("\n");

    const section = createSectionDoc(markdown);
    const result = renderMarkdown(section);

    expect(result).toMatch(/^0\.\s+First item/);
    expect(result).toContain("1. Second item");
    expect(result).toContain("2. Third item");
  });

  it("round-trips GFM task list checkbox state (this project's custom parser rule, resolving plan OQ6)", () => {
    const markdown = ["* [ ] Unchecked item", "* [x] Checked item", "* Plain item (no checkbox)"].join("\n");

    const section = createSectionDoc(markdown);
    const doc = getLiveDoc(section);

    const checkedStates: Array<boolean | null> = [];
    doc.descendants((node) => {
      if (node.type.name === "list_item") checkedStates.push(node.attrs.checked as boolean | null);
    });

    expect(checkedStates).toEqual([false, true, null]);

    const result = renderMarkdown(section);
    expect(result).toContain("[ ] Unchecked item");
    expect(result).toContain("[x] Checked item");
    expect(result).toContain("Plain item (no checkbox)");
  });
});

describe("section-doc: performance", () => {
  // Threshold: 500ms for a single applyMarkdown call (reconstruct base
  // snapshot + parse + diff + rebase + Yjs sync) on a ~10k-word section.
  // Reasoning: this is a synchronous, single-writer, single-DO operation on
  // a document sized at the plan's stated per-section ceiling (R14: ~10k
  // words/section); 500ms is comfortably inside typical MCP tool-call
  // latency budgets (low seconds) while being tight enough to catch an
  // accidentally-quadratic diff or a full-document re-render regression.
  // It is not meant to certify the DO-hosted, network-inclusive path --
  // that measurement is U8's job.
  it("diffs and applies a ~10k-word section within budget", () => {
    const words = Array.from({ length: 10_000 }, (_, i) => `word${i}`);
    const paragraphs: string[] = [];
    for (let i = 0; i < words.length; i += 50) {
      paragraphs.push(words.slice(i, i + 50).join(" "));
    }
    const bigMarkdown = paragraphs.join("\n\n");

    const section = createSectionDoc(bigMarkdown);
    const base = getBaseVersion(section);

    const edited = bigMarkdown.replace("word5000", "word5000-EDITED");

    const start = performance.now();
    applyMarkdown(section, base, edited);
    const elapsed = performance.now() - start;

    expect(renderMarkdown(section)).toContain("word5000-EDITED");
    expect(elapsed).toBeLessThan(500);
  });
});

describe("section-doc: diffSince", () => {
  it("returns an empty-ish diff when nothing changed", () => {
    const section = createSectionDoc("Unchanged content.");
    const base = getBaseVersion(section);
    const diff = diffSince(section, base);
    expect(diff.split("\n").every((line) => line.startsWith("  "))).toBe(true);
  });

  it("surfaces an added line", () => {
    const section = createSectionDoc("Line one.");
    const base = getBaseVersion(section);
    applyMarkdown(section, base, "Line one.\n\nLine two.");
    const diff = diffSince(section, base);
    expect(diff).toMatch(/\+.*Line two/);
  });
});

describe("section-doc: compactSectionDoc (KTD6/U8 retention-window compaction)", () => {
  it("reduces encoded size after many edits while leaving current content unchanged", () => {
    const section = createSectionDoc("Paragraph zero.");
    let base = getBaseVersion(section);

    // Enough churn (repeated whole-paragraph replacement, which deletes the
    // old paragraph and inserts a new one each time) to accumulate a
    // meaningful amount of tombstone history.
    for (let i = 1; i <= 200; i++) {
      ({ baseVersion: base } = applyMarkdown(section, base, `Paragraph ${i}.`));
    }

    const sizeBeforeCompaction = encodeSectionDoc(section).length;
    const contentBeforeCompaction = renderMarkdown(section);

    // Compact everything up through the CURRENT version -- the boundary
    // used here is the most permissive one (the current baseVersion itself
    // still dominates it, per isAtLeastAsRecentAs), so nothing valid is
    // lost.
    const compacted = compactSectionDoc(section, base);

    expect(renderMarkdown(compacted)).toBe(contentBeforeCompaction);
    expect(encodeSectionDoc(compacted).length).toBeLessThan(sizeBeforeCompaction);
  });

  it("a baseVersion at or after the retention boundary still reconstructs correctly post-compaction", () => {
    const section = createSectionDoc("Line one.\n\nLine two.\n\nLine three.");
    const boundary = getBaseVersion(section); // compaction boundary: doc creation time

    // More edits happen AFTER the boundary -- these must survive compaction
    // with full fidelity, since any baseVersion from here forward dominates
    // the boundary.
    let v = boundary;
    ({ baseVersion: v } = applyMarkdown(section, v, "Line one UPDATED.\n\nLine two.\n\nLine three."));
    const midVersion = v; // captured strictly after the boundary
    ({ baseVersion: v } = applyMarkdown(section, v, "Line one UPDATED.\n\nLine two UPDATED.\n\nLine three."));

    const compacted = compactSectionDoc(section, boundary);

    expect(isAtLeastAsRecentAs(midVersion, boundary)).toBe(true);
    // diffSince against a post-boundary version must still see exactly what
    // changed since it -- no silently-dropped content.
    const diff = diffSince(compacted, midVersion);
    expect(diff).toMatch(/\+.*Line two UPDATED/);
    // "Line one UPDATED" was already present as of midVersion, so it must
    // appear only as unchanged context (a "  " line), never a "+"/"-" line.
    expect(diff).not.toMatch(/^[+-].*Line one UPDATED/m);

    // A further write anchored to a post-boundary version still merges
    // correctly against the compacted doc.
    applyMarkdown(compacted, midVersion, "Line one UPDATED.\n\nLine two.\n\nLine three.\n\nLine four (new).");
    const result = renderMarkdown(compacted);
    expect(result).toContain("Line one UPDATED.");
    expect(result).toContain("Line two UPDATED.");
    expect(result).toContain("Line four (new).");
  });

  it("isAtLeastAsRecentAs correctly flags a version captured before the retention boundary as stale", () => {
    const section = createSectionDoc("Original content.");
    const staleBase = getBaseVersion(section); // captured before any of the edits below

    applyMarkdown(section, staleBase, "Edit one.");
    const boundary = getBaseVersion(section); // compaction boundary is now AFTER staleBase

    expect(isAtLeastAsRecentAs(staleBase, boundary)).toBe(false);
    expect(isAtLeastAsRecentAs(boundary, boundary)).toBe(true); // inclusive: the boundary itself is always valid
  });
});
