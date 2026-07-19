/**
 * ProseMirror schema + markdown parser/serializer for Amethyst sections (U2).
 *
 * Covers CommonMark + the GFM extensions Amethyst needs (tables, strikethrough,
 * task lists) plus an opaque pass-through node/mark for anything the parser
 * can't map to a first-class node (YAML frontmatter, `:::` custom containers,
 * unrecognized raw HTML) -- see KTD1: nothing an agent submits is ever
 * silently dropped.
 *
 * GFM plugin choice (resolves plan OQ6):
 * - Tables and strikethrough (`~~text~~`) are CORE markdown-it rules, already
 *   present in markdown-it's "default" preset (they are simply disabled in
 *   the stricter "commonmark" preset that prosemirror-markdown's own
 *   `defaultMarkdownParser` uses). Switching our tokenizer to the "default"
 *   preset gets us both for free, with zero extra dependencies.
 * - Task lists (`- [ ] foo` / `- [x] foo`) are NOT a core markdown-it rule.
 *   The obvious candidate, `markdown-it-task-lists`, turned out to be a poor
 *   fit: it works by injecting raw `html_inline` tokens containing literal
 *   `<input type="checkbox">` HTML strings (it's designed for markdown-it's
 *   HTML-rendering pipeline). `prosemirror-markdown` never calls
 *   `md.renderer.render()` -- it walks the raw token stream directly -- so
 *   that plugin's output would surface as ugly opaque HTML nodes instead of
 *   a clean `checked` attribute. Instead, this file adds a small (~15 line)
 *   custom `core` ruler rule that runs after block parsing (so list item
 *   paragraph tokens still hold raw, un-inline-parsed text), detects a
 *   leading `[ ] `/`[x] `/`[X] ` marker, strips it, and stamps a `checked`
 *   attribute directly on the `list_item_open` token. This is the same
 *   technique ProseMirror-ecosystem editors (e.g. Tiptap's TaskItem) use.
 */

import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import {
  MarkdownParser,
  MarkdownSerializer,
  MarkdownSerializerState,
  type ParseSpec,
} from "prosemirror-markdown";
import { type Node as PMNode, Schema } from "prosemirror-model";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const markdownSchema = new Schema({
  nodes: {
    doc: {
      // "block*" (not "block+"): an empty section is a valid, non-error
      // state (freshly created section / "clear all content" edit).
      content: "block*",
    },
    paragraph: {
      content: "inline*",
      group: "block",
    },
    blockquote: {
      content: "block+",
      group: "block",
    },
    horizontal_rule: {
      group: "block",
    },
    heading: {
      attrs: { level: { default: 1 } },
      content: "inline*",
      group: "block",
      defining: true,
    },
    code_block: {
      content: "text*",
      group: "block",
      code: true,
      defining: true,
      marks: "",
      attrs: { params: { default: "" } },
    },
    ordered_list: {
      content: "list_item+",
      group: "block",
      attrs: { order: { default: 1 }, tight: { default: false } },
    },
    bullet_list: {
      content: "list_item+",
      group: "block",
      attrs: { tight: { default: false } },
    },
    list_item: {
      content: "block+",
      defining: true,
      // null = plain list item; true/false = GFM task-list item state.
      attrs: { checked: { default: null } },
    },
    table: {
      content: "table_row+",
      group: "block",
      isolating: true,
    },
    table_row: {
      content: "(table_cell | table_header)+",
    },
    table_cell: {
      content: "inline*",
      attrs: { alignment: { default: null } },
    },
    table_header: {
      content: "inline*",
      attrs: { alignment: { default: null } },
    },
    // Opaque pass-through for block-level content the parser can't map to
    // a first-class node: YAML frontmatter, `:::name ... :::` custom
    // containers, and raw HTML blocks. `raw` holds the verbatim source.
    opaque_block: {
      group: "block",
      atom: true,
      attrs: { raw: { default: "" }, kind: { default: "unknown" } },
    },
    text: {
      group: "inline",
    },
    image: {
      inline: true,
      group: "inline",
      attrs: {
        src: {},
        alt: { default: null },
        title: { default: null },
      },
    },
    hard_break: {
      inline: true,
      group: "inline",
    },
    // Inline counterpart of opaque_block, for raw inline HTML.
    opaque_inline: {
      inline: true,
      group: "inline",
      atom: true,
      attrs: { raw: { default: "" }, kind: { default: "unknown" } },
    },
  },
  marks: {
    em: {},
    strong: {},
    code: { code: true },
    link: {
      attrs: { href: {}, title: { default: null } },
      inclusive: false,
    },
    strikethrough: {},
  },
});

// ---------------------------------------------------------------------------
// Tokenizer: markdown-it "default" preset (tables + strikethrough built in)
// with HTML tokens enabled (so unrecognized raw HTML becomes a distinct,
// opaque-mappable token instead of being silently flattened into plain text)
// plus two small custom block rules for frontmatter and custom containers.
// ---------------------------------------------------------------------------

function frontmatterRule(
  state: import("markdown-it/lib/rules_block/state_block.mjs").default,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  if (startLine !== 0) return false;
  const firstLineStart = state.bMarks[startLine]! + state.tShift[startLine]!;
  const firstLineEnd = state.eMarks[startLine]!;
  if (state.src.slice(firstLineStart, firstLineEnd).trim() !== "---") return false;

  let closingLine = -1;
  for (let line = startLine + 1; line < endLine; line++) {
    const lineStart = state.bMarks[line]! + state.tShift[line]!;
    const lineEnd = state.eMarks[line]!;
    if (state.src.slice(lineStart, lineEnd).trim() === "---") {
      closingLine = line;
      break;
    }
  }
  if (closingLine === -1) return false;
  if (silent) return true;

  const rawStart = state.bMarks[startLine]!;
  const rawEnd = state.eMarks[closingLine]!;
  const token = state.push("opaque_frontmatter", "", 0);
  token.content = state.src.slice(rawStart, rawEnd);
  token.map = [startLine, closingLine + 1];
  state.line = closingLine + 1;
  return true;
}

function containerRule(
  state: import("markdown-it/lib/rules_block/state_block.mjs").default,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  const lineStart = state.bMarks[startLine]! + state.tShift[startLine]!;
  const lineEnd = state.eMarks[startLine]!;
  const firstLine = state.src.slice(lineStart, lineEnd);
  if (!/^:::\S*\s*$/.test(firstLine.trim())) return false;

  let closingLine = -1;
  for (let line = startLine + 1; line < endLine; line++) {
    const cLineStart = state.bMarks[line]! + state.tShift[line]!;
    const cLineEnd = state.eMarks[line]!;
    if (state.src.slice(cLineStart, cLineEnd).trim() === ":::") {
      closingLine = line;
      break;
    }
  }
  if (closingLine === -1) return false;
  if (silent) return true;

  const rawStart = state.bMarks[startLine]!;
  const rawEnd = state.eMarks[closingLine]!;
  const token = state.push("opaque_container", "", 0);
  token.content = state.src.slice(rawStart, rawEnd);
  token.map = [startLine, closingLine + 1];
  state.line = closingLine + 1;
  return true;
}

function taskListMarkerRule(state: { tokens: Token[] }): void {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const openTok = tokens[i]!;
    if (openTok.type !== "list_item_open") continue;
    const paraTok = tokens[i + 1];
    const inlineTok = tokens[i + 2];
    if (paraTok?.type !== "paragraph_open") continue;
    if (inlineTok?.type !== "inline") continue;
    const match = /^\[( |x|X)\]\s(.*)$/s.exec(inlineTok.content);
    if (!match) continue;
    const checked = match[1] !== " ";
    inlineTok.content = match[2] ?? "";
    openTok.attrSet("checked", checked ? "true" : "false");
  }
}

function createTokenizer(): MarkdownIt {
  const md = MarkdownIt("default", { html: true });
  md.block.ruler.before("table", "opaque_frontmatter", frontmatterRule);
  md.block.ruler.before("table", "opaque_container", containerRule);
  md.core.ruler.after("block", "task_list_marker", taskListMarkerRule);
  return md;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

function listIsTight(tokens: Token[], i: number): boolean {
  let index = i;
  while (++index < tokens.length) {
    if (tokens[index]!.type !== "list_item_open") return !!tokens[index]!.hidden;
  }
  return false;
}

function textAlign(tok: Token): "left" | "right" | "center" | null {
  const style = tok.attrGet("style");
  if (!style) return null;
  const match = /text-align:(left|right|center)/.exec(style);
  return (match?.[1] as "left" | "right" | "center" | undefined) ?? null;
}

const parserTokens: { [type: string]: ParseSpec } = {
  blockquote: { block: "blockquote" },
  paragraph: { block: "paragraph" },
  list_item: {
    block: "list_item",
    getAttrs: (tok) => {
      const checked = tok.attrGet("checked");
      return { checked: checked === null ? null : checked === "true" };
    },
  },
  bullet_list: {
    block: "bullet_list",
    getAttrs: (_tok, tokens, i) => ({ tight: listIsTight(tokens, i) }),
  },
  ordered_list: {
    block: "ordered_list",
    getAttrs: (tok, tokens, i) => {
      const startAttr = tok.attrGet("start");
      return {
        order: startAttr === null ? 1 : Number(startAttr),
        tight: listIsTight(tokens, i),
      };
    },
  },
  heading: { block: "heading", getAttrs: (tok) => ({ level: +tok.tag.slice(1) }) },
  code_block: { block: "code_block", noCloseToken: true },
  fence: {
    block: "code_block",
    getAttrs: (tok) => ({ params: tok.info || "" }),
    noCloseToken: true,
  },
  hr: { node: "horizontal_rule" },
  table: { block: "table" },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: "table_row" },
  th: { block: "table_header", getAttrs: (tok) => ({ alignment: textAlign(tok) }) },
  td: { block: "table_cell", getAttrs: (tok) => ({ alignment: textAlign(tok) }) },
  image: {
    node: "image",
    getAttrs: (tok) => ({
      src: tok.attrGet("src"),
      title: tok.attrGet("title") || null,
      alt: tok.children?.[0]?.content || null,
    }),
  },
  hardbreak: { node: "hard_break" },
  em: { mark: "em" },
  strong: { mark: "strong" },
  s: { mark: "strikethrough" },
  link: {
    mark: "link",
    getAttrs: (tok) => ({
      href: tok.attrGet("href"),
      title: tok.attrGet("title") || null,
    }),
  },
  code_inline: { mark: "code", noCloseToken: true },
  opaque_frontmatter: {
    node: "opaque_block",
    noCloseToken: true,
    getAttrs: (tok) => ({ raw: tok.content, kind: "frontmatter" }),
  },
  opaque_container: {
    node: "opaque_block",
    noCloseToken: true,
    getAttrs: (tok) => ({ raw: tok.content, kind: "container" }),
  },
  html_block: {
    node: "opaque_block",
    noCloseToken: true,
    getAttrs: (tok) => ({ raw: tok.content, kind: "html" }),
  },
  html_inline: {
    node: "opaque_inline",
    noCloseToken: true,
    getAttrs: (tok) => ({ raw: tok.content, kind: "html" }),
  },
};

export const markdownParser = new MarkdownParser(markdownSchema, createTokenizer(), parserTokens);

export function parseMarkdown(text: string): PMNode {
  return markdownParser.parse(text);
}

// ---------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------

function alignMarkup(alignment: string | null): string {
  switch (alignment) {
    case "left":
      return ":--";
    case "right":
      return "--:";
    case "center":
      return ":-:";
    default:
      return "---";
  }
}

// `MarkdownSerializerState`'s constructor (and its `.out`/`.inAutolink`
// fields, used below and in the `link` mark serializer) are marked
// `@internal` in prosemirror-markdown's JSDoc, so the generated .d.ts omits
// them even though the runtime class genuinely accepts/exposes them --
// this is the same constructor `MarkdownSerializer.serialize()` uses
// internally. Casting through `any` here mirrors that internal usage; there
// is no supported public API for rendering an isolated inline fragment
// (e.g. one table cell) to a markdown string otherwise.
const MarkdownSerializerStateCtor = MarkdownSerializerState as unknown as new (
  nodes: unknown,
  marks: unknown,
  options: unknown,
) => MarkdownSerializerState & { out: string };

function cellText(node: PMNode): string {
  const cellState = new MarkdownSerializerStateCtor(markdownSerializer.nodes, markdownSerializer.marks, {});
  cellState.renderInline(node);
  return cellState.out.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export const markdownSerializer = new MarkdownSerializer(
  {
    blockquote(state, node) {
      state.wrapBlock("> ", null, node, () => state.renderContent(node));
    },
    code_block(state, node) {
      const backticks = node.textContent.match(/`{3,}/gm);
      const fence = backticks ? `${backticks.sort().slice(-1)[0] as string}\`` : "```";
      state.write(`${fence + (node.attrs.params || "")}\n`);
      state.text(node.textContent, false);
      state.write("\n");
      state.write(fence);
      state.closeBlock(node);
    },
    heading(state, node) {
      state.write(`${state.repeat("#", node.attrs.level as number)} `);
      state.renderInline(node, false);
      state.closeBlock(node);
    },
    horizontal_rule(state, node) {
      state.write((node.attrs.markup as string) || "---");
      state.closeBlock(node);
    },
    bullet_list(state, node) {
      state.renderList(node, "  ", (i) => {
        const item = node.child(i);
        const checked = item.attrs.checked;
        const marker = checked === true ? "[x] " : checked === false ? "[ ] " : "";
        return `* ${marker}`;
      });
    },
    ordered_list(state, node) {
      const start = (node.attrs.order as number) ?? 1;
      const maxW = String(start + node.childCount - 1).length;
      const space = state.repeat(" ", maxW + 2);
      state.renderList(node, space, (i) => {
        const item = node.child(i);
        const checked = item.attrs.checked;
        const marker = checked === true ? "[x] " : checked === false ? "[ ] " : "";
        const nStr = String(start + i);
        return `${state.repeat(" ", maxW - nStr.length) + nStr}. ${marker}`;
      });
    },
    list_item(state, node) {
      state.renderContent(node);
    },
    paragraph(state, node) {
      state.renderInline(node);
      state.closeBlock(node);
    },
    image(state, node) {
      state.write(
        "![" +
          state.esc((node.attrs.alt as string) || "") +
          "](" +
          (node.attrs.src as string).replace(/[()]/g, "\\$&") +
          (node.attrs.title ? ` "${(node.attrs.title as string).replace(/"/g, '\\"')}"` : "") +
          ")",
      );
    },
    hard_break(state, node, parent, index) {
      for (let i = index + 1; i < parent.childCount; i++) {
        if (parent.child(i).type !== node.type) {
          state.write("\\\n");
          return;
        }
      }
    },
    table(state, node) {
      const rows: PMNode[] = [];
      node.forEach((row) => {
        rows.push(row);
      });
      rows.forEach((row, rowIndex) => {
        const cells: string[] = [];
        const aligns: (string | null)[] = [];
        row.forEach((cell) => {
          cells.push(cellText(cell));
          aligns.push((cell.attrs.alignment as string | null) ?? null);
        });
        state.write(`| ${cells.join(" | ")} |`);
        state.ensureNewLine();
        if (rowIndex === 0) {
          state.write(`| ${aligns.map(alignMarkup).join(" | ")} |`);
          state.ensureNewLine();
        }
      });
      state.closeBlock(node);
    },
    opaque_block(state, node) {
      state.write(node.attrs.raw as string);
      state.closeBlock(node);
    },
    opaque_inline(state, node) {
      state.write(node.attrs.raw as string);
    },
    text(state, node) {
      // @ts-expect-error -- see MarkdownSerializerStateCtor note above.
      state.text(node.text as string, !state.inAutolink);
    },
  },
  {
    em: { open: "*", close: "*", mixable: true, expelEnclosingWhitespace: true },
    strong: { open: "**", close: "**", mixable: true, expelEnclosingWhitespace: true },
    strikethrough: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
    link: {
      open(state, mark, parent, index) {
        // @ts-expect-error -- state.inAutolink is a private scratch field on
        // MarkdownSerializerState, mirroring prosemirror-markdown's own default.
        state.inAutolink = isPlainURL(mark, parent, index);
        // @ts-expect-error
        return state.inAutolink ? "<" : "[";
      },
      close(state, mark, _parent, _index) {
        // @ts-expect-error
        const inAutolink = state.inAutolink;
        // @ts-expect-error
        state.inAutolink = undefined;
        return inAutolink
          ? ">"
          : "](" +
              (mark.attrs.href as string).replace(/[()"]/g, "\\$&") +
              (mark.attrs.title ? ` "${(mark.attrs.title as string).replace(/"/g, '\\"')}"` : "") +
              ")";
      },
      mixable: true,
    },
    code: {
      open: (_state, _mark, parent, index) => backticksFor(parent.child(index), -1),
      close: (_state, _mark, parent, index) => backticksFor(parent.child(index - 1), 1),
      escape: false,
    },
  },
);

function isPlainURL(link: import("prosemirror-model").Mark, parent: PMNode, index: number): boolean {
  if (link.attrs.title || !/^\w+:/.test(link.attrs.href as string)) return false;
  const content = parent.child(index);
  if (!content.isText || content.text !== link.attrs.href || content.marks[content.marks.length - 1] !== link)
    return false;
  return index === parent.childCount - 1 || !link.isInSet(parent.child(index + 1).marks);
}

function backticksFor(node: PMNode, side: number): string {
  const ticks = /`+/g;
  let len = 0;
  if (node.isText) {
    for (const match of (node.text as string).matchAll(ticks)) {
      len = Math.max(len, match[0].length);
    }
  }
  let result = len > 0 && side > 0 ? " `" : "`";
  for (let i = 0; i < len; i++) result += "`";
  if (len > 0 && side < 0) result += " ";
  return result;
}

export function renderMarkdownDoc(doc: PMNode): string {
  return markdownSerializer.serialize(doc, { tightLists: true });
}
