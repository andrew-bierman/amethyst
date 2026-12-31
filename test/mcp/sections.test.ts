import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { UPDATE_SECTION_DESCRIPTION } from "../../src/mcp/server.ts";
import { createDocument } from "../../src/mcp/tools/documents.ts";
import {
  createSection,
  deleteSection,
  listSections,
  readSection,
  updateSection,
} from "../../src/mcp/tools/sections.ts";
import { DocumentNotFoundError } from "../../src/mcp/tools/shared.ts";
import { expectRejection } from "../support/expect-rejection.ts";

describe("sections.ts MCP tool handlers (U7)", () => {
  it("discovery contract explains applied, conflict, and stale recovery", () => {
    expect(UPDATE_SECTION_DESCRIPTION).toContain("status=applied");
    expect(UPDATE_SECTION_DESCRIPTION).toContain("status=conflict");
    expect(UPDATE_SECTION_DESCRIPTION).toContain("overlapping_changes");
    expect(UPDATE_SECTION_DESCRIPTION).toContain("re_read_and_retry");
    expect(UPDATE_SECTION_DESCRIPTION).toContain("BaseVersionTooStaleError");
  });
  it("full lifecycle: create section, read, update (anchored to the read's baseVersion), delete", async () => {
    const doc = await createDocument(env, "Doc", "agent-a");

    const created = await createSection(env, doc.docId, "Intro", undefined, "agent-a");
    expect((await listSections(env, doc.docId, "agent-a")).map((s) => s.sectionId)).toEqual([
      created.sectionId,
    ]);

    const read = await readSection(env, doc.docId, created.sectionId, "agent-a");
    expect(read.markdown).toBe("");

    const updated = await updateSection(
      env,
      doc.docId,
      created.sectionId,
      "Hello, world.",
      read.baseVersion,
      "agent-a",
    );
    expect(updated.markdown).toBe("Hello, world.");

    await deleteSection(env, doc.docId, created.sectionId, "agent-a");
    expect(await listSections(env, doc.docId, "agent-a")).toEqual([]);
  });

  it("read_section on section 3 of a 50-section doc returns only section 3's content, sibling sections untouched", async () => {
    const doc = await createDocument(env, "Big Doc", "agent-a");

    const sections = [];
    for (let i = 0; i < 50; i++) {
      sections.push(await createSection(env, doc.docId, `Section ${i}`, undefined, "agent-a"));
    }

    const target = sections[3]!;
    const targetRead = await readSection(env, doc.docId, target.sectionId, "agent-a");
    await updateSection(
      env,
      doc.docId,
      target.sectionId,
      "Only section 3's content.",
      targetRead.baseVersion,
      "agent-a",
    );

    const reread = await readSection(env, doc.docId, target.sectionId, "agent-a");
    expect(reread.markdown).toBe("Only section 3's content.");

    // A sibling section is untouched -- proves R5's scoping through the tool layer.
    const sibling = await readSection(env, doc.docId, sections[10]!.sectionId, "agent-a");
    expect(sibling.markdown).toBe("");
  });

  it("two agents' read -> update round-trips on the same section, anchored to the same baseVersion, converge with neither edit lost", async () => {
    const doc = await createDocument(env, "Collab Doc", "agent-a");
    const section = await createSection(env, doc.docId, "Section", undefined, "agent-a");

    const baseline = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "Paragraph one.\n\nParagraph two.",
      (await readSection(env, doc.docId, section.sectionId, "agent-a")).baseVersion,
      "agent-a",
    );

    // Both agents read the SAME baseVersion before either writes.
    const readA = await readSection(env, doc.docId, section.sectionId, "agent-a");
    const readB = await readSection(env, doc.docId, section.sectionId, "agent-a");
    expect(readA.baseVersion).toBe(readB.baseVersion);
    expect(readA.baseVersion).toBe(baseline.baseVersion);

    const _afterA = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "Paragraph one, edited by A.\n\nParagraph two.",
      readA.baseVersion,
      "agent-a",
    );
    const afterB = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "Paragraph one.\n\nParagraph two, edited by B.",
      readB.baseVersion,
      "agent-a",
    );

    expect(afterB.markdown).toContain("edited by A");
    expect(afterB.markdown).toContain("edited by B");
  });

  it("returns actionable conflict recovery through the MCP handler without changing live content", async () => {
    const doc = await createDocument(env, "Conflict Doc", "agent-a");
    const section = await createSection(env, doc.docId, "Estimate", undefined, "agent-a");
    const empty = await readSection(env, doc.docId, section.sectionId, "agent-a");
    const seeded = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "The estimate is three days.",
      empty.baseVersion,
      "agent-a",
    );
    const first = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "The estimate is five days.",
      seeded.baseVersion,
      "agent-a",
    );
    const conflict = await updateSection(
      env,
      doc.docId,
      section.sectionId,
      "The estimate is eight days.",
      seeded.baseVersion,
      "agent-a",
    );

    expect(conflict.status).toBe("conflict");
    if (conflict.status !== "conflict") throw new Error("expected conflict recovery result");
    expect(conflict.code).toBe("overlapping_changes");
    expect(conflict.recovery).toBe("re_read_and_retry");
    expect(conflict.markdown).toBe(first.markdown);
    expect((await readSection(env, doc.docId, section.sectionId, "agent-a")).markdown).toBe(first.markdown);
  });

  it("calling a tool with an unknown docId returns a clear DocumentNotFoundError, not a crash", async () => {
    const spy = vi.spyOn(env.DOCUMENT_COORDINATOR_DO, "getByName");
    try {
      const err = await expectRejection(readSection(env, "does-not-exist", "irrelevant", "agent-a"));
      expect(err).toBeInstanceOf(DocumentNotFoundError);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("calling a tool with a blank docId returns a clear DocumentNotFoundError, without a registry call", async () => {
    const spy = vi.spyOn(env.REGISTRY_DO, "getByName");
    try {
      for (const docId of ["", "   "]) {
        const err = await expectRejection(readSection(env, docId, "irrelevant", "agent-a"));
        expect(err).toBeInstanceOf(DocumentNotFoundError);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("calling a tool with an unknown sectionId (on a known doc) returns a clear SectionNotFoundError, not a crash", async () => {
    const doc = await createDocument(env, "Doc", "agent-a");
    const err = await expectRejection(readSection(env, doc.docId, "does-not-exist", "agent-a"));
    expect(err.name).toBe("SectionNotFoundError");
  });

  it("an agent not on the document's collaborator list is rejected on a direct read_section/update_section call", async () => {
    const doc = await createDocument(env, "Private Doc", "agent-a");
    const section = await createSection(env, doc.docId, "Section", undefined, "agent-a");

    const readErr = await expectRejection(readSection(env, doc.docId, section.sectionId, "intruder"));
    expect(readErr.name).toBe("NotCollaboratorError");

    const writeErr = await expectRejection(
      updateSection(env, doc.docId, section.sectionId, "hacked", "irrelevant", "intruder"),
    );
    expect(writeErr.name).toBe("NotCollaboratorError");
  });
});
