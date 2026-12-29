import { describe, expect, it } from "vitest";
import { EmptyMarkdownError, splitMarkdownIntoSections } from "../../tools/cli/markdown-sections.ts";

const markdown = (...lines: string[]) => lines.join("\n");

describe("splitMarkdownIntoSections", () => {
  it("uses the leading H1 as the title and splits at the shallowest repeated level", () => {
    expect(
      splitMarkdownIntoSections(
        markdown("# Plan", "", "Intro.", "", "## Goals", "One.", "", "### Detail", "Two.", "", "## Risks"),
      ),
    ).toEqual({
      title: "Plan",
      sections: [
        { title: "Overview", markdown: "Intro." },
        { title: "Goals", markdown: "One.\n\n### Detail\nTwo." },
        { title: "Risks", markdown: "" },
      ],
    });
  });

  it("starts a section at a lone heading that is shallower than the repeated level", () => {
    const { sections } = splitMarkdownIntoSections(
      markdown("### One", "a", "### Two", "b", "## Parent", "c"),
    );
    expect(sections).toEqual([
      { title: "One", markdown: "a" },
      { title: "Two", markdown: "b" },
      { title: "Parent", markdown: "c" },
    ]);
  });

  it("falls back to the only heading level when none repeats", () => {
    expect(splitMarkdownIntoSections(markdown("# Plan", "## Goals", "Text"))).toEqual({
      title: "Plan",
      sections: [{ title: "Goals", markdown: "Text" }],
    });
  });

  it("treats repeated H1s as sections and nests their subheadings under the exported H2", () => {
    expect(splitMarkdownIntoSections(markdown("# One", "## Sub", "a", "###### Deep", "# Two", "b"))).toEqual({
      sections: [
        { title: "One", markdown: "### Sub\na\n###### Deep" },
        { title: "Two", markdown: "b" },
      ],
    });
  });

  it("does not take a title from an H1 that follows other content", () => {
    expect(splitMarkdownIntoSections(markdown("Badge", "", "# Plan", "", "Text"))).toEqual({
      sections: [
        { title: "Overview", markdown: "Badge" },
        { title: "Plan", markdown: "Text" },
      ],
    });
  });

  it("keeps a document without headings as one Overview section", () => {
    expect(splitMarkdownIntoSections("Just text.\n")).toEqual({
      sections: [{ title: "Overview", markdown: "Just text." }],
    });
  });

  it("returns a title and no sections for a lone H1", () => {
    expect(splitMarkdownIntoSections("# Plan\n")).toEqual({ title: "Plan", sections: [] });
  });

  it.each([
    ["backtick fence", ["```sh", "## not a heading", "```"]],
    ["tilde fence containing backticks", ["~~~", "```", "## not a heading", "~~~"]],
    ["longer fence containing a shorter one", ["````md", "```", "## not a heading", "```", "````"]],
    ["fence inside a list item", ["- step", "  ```sh", "  ## not a heading", "  ```"]],
    ["fence opened on a list marker", ["- ```sh", "  ## not a heading", "  ```"]],
    ["HTML comment", ["<!--", "## not a heading", "-->"]],
    ["preformatted HTML", ["<pre>", "## not a heading", "</pre>"]],
    ["custom container", [":::note", "## not a heading", ":::"]],
    ["indented code", ["    ## not a heading"]],
  ])("ignores headings inside a %s", (_label, block) => {
    expect(splitMarkdownIntoSections(markdown("## One", "", ...block, "", "## Two", "End"))).toEqual({
      sections: [
        { title: "One", markdown: block.join("\n") },
        { title: "Two", markdown: "End" },
      ],
    });
  });

  it("extends an unterminated fence to the end, but not an unterminated container", () => {
    expect(splitMarkdownIntoSections(markdown("## One", "```", "## code")).sections).toEqual([
      { title: "One", markdown: "```\n## code" },
    ]);
    expect(splitMarkdownIntoSections(markdown("## One", ":::note", "## Two")).sections).toEqual([
      { title: "One", markdown: ":::note" },
      { title: "Two", markdown: "" },
    ]);
  });

  it("ends a list item's fence where the list item ends", () => {
    const { sections } = splitMarkdownIntoSections(markdown("## One", "- ```", "  code", "## Two", "End"));
    expect(sections).toEqual([
      { title: "One", markdown: "- ```\n  code" },
      { title: "Two", markdown: "End" },
    ]);
  });

  it("scans a long spaced thematic break in linear time", () => {
    // An ambiguous fence pattern needs about 2^59 backtracking steps for this line.
    const rule = Array.from({ length: 60 }, () => "-").join("  ");
    expect(splitMarkdownIntoSections(markdown("## One", rule, "## Two", "End")).sections).toEqual([
      { title: "One", markdown: rule },
      { title: "Two", markdown: "End" },
    ]);
  });

  it("tolerates CRLF, a byte order mark, and YAML frontmatter", () => {
    const frontmatter = ["---", "owner: platform", "# comment", "---"];
    const source = [...frontmatter, "", "# Plan", "", "## One", "", "a", "", "## Two", "b", ""].join("\r\n");
    expect(splitMarkdownIntoSections(`\uFEFF${source}`)).toEqual({
      title: "Plan",
      sections: [
        { title: "Overview", markdown: "---\nowner: platform\n# comment\n---" },
        { title: "One", markdown: "a" },
        { title: "Two", markdown: "b" },
      ],
    });
  });

  it("joins frontmatter and preamble text in one Overview section", () => {
    const { sections } = splitMarkdownIntoSections(
      markdown("---", "a: 1", "---", "# Plan", "Intro", "## One"),
    );
    expect(sections[0]).toEqual({ title: "Overview", markdown: "---\na: 1\n---\n\nIntro" });
  });

  it("strips closing hashes and requires a space after the opening ones", () => {
    const { sections } = splitMarkdownIntoSections(
      markdown("## One ##", "#hashtag", "##", "## C#", "####### seven"),
    );
    expect(sections).toEqual([
      { title: "One", markdown: "#hashtag\n##" },
      { title: "C#", markdown: "####### seven" },
    ]);
  });

  it("copies link definitions into the sections that reference them", () => {
    const { sections } = splitMarkdownIntoSections(
      markdown(
        "## One",
        "See [the RFC][rfc].",
        "## Two",
        "No links.",
        "## Three",
        "[RFC]: https://example.com/rfc 'RFC'",
        "[^1]: footnote",
      ),
    );
    expect(sections.map((section) => section.markdown)).toEqual([
      "See [the RFC][rfc].\n\n[RFC]: https://example.com/rfc 'RFC'",
      "No links.",
      "[RFC]: https://example.com/rfc 'RFC'\n[^1]: footnote",
    ]);
  });

  it.each(["", "\n\n", " \r\n\t\r\n", "\uFEFF"])("rejects empty input %j", (source) => {
    expect(() => splitMarkdownIntoSections(source)).toThrow(EmptyMarkdownError);
  });
});
