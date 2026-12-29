/** Pure Markdown splitting for `amethyst import`. Must stay free of runtime-specific imports. */

export interface MarkdownSection {
  title: string;
  /** Section body without its own heading. Empty when the heading has no content. */
  markdown: string;
}

export interface SplitMarkdown {
  /** Text of the leading H1, when it is the document's only H1. */
  title?: string;
  sections: MarkdownSection[];
}

export class EmptyMarkdownError extends Error {
  constructor() {
    super("The Markdown input is empty.");
    this.name = "EmptyMarkdownError";
  }
}

export const PREAMBLE_SECTION_TITLE = "Overview";

interface Heading {
  line: number;
  level: number;
  text: string;
}

/**
 * Splits a document at the shallowest ATX heading level that repeats, or at
 * the shallowest level present when none does. Headings shallower than that
 * level also start a section, so a lone parent heading is never buried in the
 * body of an unrelated one.
 */
export function splitMarkdownIntoSections(source: string): SplitMarkdown {
  const lines = source
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  if (lines.every((line) => line.trim() === "")) throw new EmptyMarkdownError();

  const contentStart = frontmatterLength(lines);
  const frontmatter = lines.slice(0, contentStart).join("\n");
  const { headings, definitions } = scan(lines, contentStart);

  // Headings without text cannot name a section, so they stay in the body.
  const candidates = headings.filter((heading) => heading.text !== "");
  const firstContentLine = lines.findIndex((line, index) => index >= contentStart && line.trim() !== "");
  const topLevel = candidates.filter((heading) => heading.level === 1);
  const titleHeading =
    topLevel.length === 1 && topLevel[0]?.line === firstContentLine ? topLevel[0] : undefined;

  const sectionHeadings = candidates.filter((heading) => heading !== titleHeading);
  const splitLevel = chooseSplitLevel(sectionHeadings);
  const boundaries = sectionHeadings.filter((heading) => heading.level <= splitLevel);

  if (splitLevel === 1) {
    // The canonical projection renders every section title as an H2. Nested
    // headings move down with it, or an H2 would become its parent's sibling.
    for (const heading of headings) {
      if (heading.level > 1 && heading.level < 6) {
        lines[heading.line] = lines[heading.line]!.replace("#", "##");
      }
    }
  }

  const preambleStart = titleHeading ? titleHeading.line + 1 : contentStart;
  const preamble = [frontmatter, body(lines, preambleStart, boundaries[0]?.line)]
    .filter((part) => part !== "")
    .join("\n\n");
  const sections = boundaries.map((heading, index) => ({
    title: heading.text,
    markdown: body(lines, heading.line + 1, boundaries[index + 1]?.line),
  }));
  if (preamble !== "") sections.unshift({ title: PREAMBLE_SECTION_TITLE, markdown: preamble });

  return {
    ...(titleHeading ? { title: titleHeading.text } : {}),
    sections: sections.map((section) => ({
      title: section.title,
      markdown: withReferencedDefinitions(section.markdown, definitions),
    })),
  };
}

function chooseSplitLevel(headings: Heading[]): number {
  const levels = headings.map((heading) => heading.level).sort((left, right) => left - right);
  return levels.find((level, index) => levels[index + 1] === level) ?? levels[0] ?? 0;
}

/** Joins a line range, dropping blank edges but keeping the first line's indentation. */
function body(lines: string[], start: number, end = lines.length): string {
  let first = start;
  while (first < end && lines[first]!.trim() === "") first += 1;
  return lines.slice(first, end).join("\n").trimEnd();
}

/** Number of leading lines occupied by YAML frontmatter, using the server parser's delimiters. */
function frontmatterLength(lines: string[]): number {
  if (lines[0]?.trim() !== "---") return 0;
  const closing = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  return closing === -1 ? 0 : closing + 1;
}

function scan(lines: string[], start: number): { headings: Heading[]; definitions: Map<string, string> } {
  const headings: Heading[] = [];
  const definitions = new Map<string, string>();
  for (let index = start; index < lines.length; index += 1) {
    const opaqueEnd = opaqueBlockEnd(lines, index);
    if (opaqueEnd !== undefined) {
      index = opaqueEnd;
      continue;
    }
    const line = lines[index]!;
    const heading = /^ {0,3}(#{1,6})(?:[ \t](.*))?$/.exec(line);
    if (heading) {
      const text = (heading[2] ?? "")
        .trim()
        .replace(/(?:^|[ \t])#+$/, "")
        .trim();
      headings.push({ line: index, level: heading[1]!.length, text });
      continue;
    }
    const label = definitionLabel(line);
    if (label !== undefined && !definitions.has(label)) definitions.set(label, line.trim());
  }
  return { headings, definitions };
}

/** HTML blocks whose content CommonMark leaves uninterpreted until an explicit end marker. */
const HTML_BLOCKS: ReadonlyArray<{ open: RegExp; close: RegExp }> = [
  { open: /^ {0,3}<!--/, close: /-->/ },
  { open: /^ {0,3}<(?:pre|script|style|textarea)(?:[\s>]|$)/i, close: /<\/(?:pre|script|style|textarea)>/i },
];

/**
 * Last line of the uninterpreted block opening at `start`, if one does:
 * fenced code, raw HTML, or a `:::` container. Lines that look like headings
 * inside these are content.
 */
function opaqueBlockEnd(lines: string[], start: number): number | undefined {
  const line = lines[start]!;

  // A fence may open on the same line as its list marker ("- ```sh"). Each
  // marker must take all the whitespace after it: otherwise a long spaced
  // rule ("-  -  -  ...") can be divided in exponentially many ways.
  const fence = /^((?: {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(?![ \t]))*) {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
  if (fence) {
    const containerIndent = fence[1]!.length;
    const marker = fence[2]!;
    for (let index = start + 1; index < lines.length; index += 1) {
      const candidate = lines[index]!;
      // Content that is indented less than the list item ends the item and its fence.
      if (candidate.trim() !== "" && candidate.search(/\S/) < containerIndent) return index - 1;
      const text = candidate.trim();
      const isClosing = text.length >= marker.length && text === marker[0]!.repeat(text.length);
      if (isClosing && candidate.search(/\S/) <= containerIndent + 3) return index;
    }
    return lines.length - 1;
  }

  const html = HTML_BLOCKS.find(({ open }) => open.test(line));
  if (html) {
    const closing = lines.findIndex((candidate, index) => index >= start && html.close.test(candidate));
    return closing === -1 ? lines.length - 1 : closing;
  }

  if (/^:::\S*$/.test(line.trim())) {
    // Unlike code and HTML, an unterminated container is ordinary text.
    const closing = lines.findIndex((candidate, index) => index > start && candidate.trim() === ":::");
    return closing === -1 ? undefined : closing;
  }
  return undefined;
}

const LINK_DEFINITION =
  /^ {0,3}\[((?:[^\]\\]|\\.)+)\]:[ \t]*(?:<[^>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;

function definitionLabel(line: string): string | undefined {
  const label = LINK_DEFINITION.exec(line)?.[1];
  // Footnotes share the syntax but are not link definitions.
  return label === undefined || label.startsWith("^") ? undefined : normalizeLabel(label);
}

function normalizeLabel(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Each section is parsed on its own, so a reference link whose definition
 * lives in another section would degrade to plain text. Copy in only the
 * definitions a section uses.
 */
function withReferencedDefinitions(markdown: string, definitions: Map<string, string>): string {
  if (definitions.size === 0) return markdown;
  const own = new Set(markdown.split("\n").map(definitionLabel));
  const searchable = normalizeLabel(markdown);
  const missing = [...definitions]
    .filter(([label]) => !own.has(label) && searchable.includes(`[${label}]`))
    .map(([, definition]) => definition);
  return missing.length === 0 ? markdown : `${markdown}\n\n${missing.join("\n")}`;
}
