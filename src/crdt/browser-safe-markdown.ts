import { Fragment, type Mark, type Node as PMNode } from "prosemirror-model";
import { markdownSchema, parseMarkdown, renderMarkdownDoc } from "./markdown-schema.ts";

export type BrowserProjectionWarningCode =
  | "raw_html_escaped"
  | "unsafe_link_removed"
  | "image_loading_disabled";

export interface BrowserMarkdownProjection {
  /** Markdown safe to pass to a browser renderer configured with raw HTML disabled. */
  markdown: string;
  /** Machine-readable reasons the browser projection differs from canonical Markdown. */
  warnings: BrowserProjectionWarningCode[];
}

function isSafeLink(href: string): boolean {
  if (href.startsWith("#") || href.startsWith("/") || href.startsWith("./") || href.startsWith("../")) {
    return true;
  }
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

function escapeHtml(raw: string): string {
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Builds the deliberately separate browser projection from canonical raw
 * Markdown. This function never mutates the stored/Yjs document. Consumers
 * must still render the result with raw HTML disabled and a restrictive CSP.
 */
export function projectMarkdownForBrowser(canonicalMarkdown: string): BrowserMarkdownProjection {
  const warnings = new Set<BrowserProjectionWarningCode>();
  const canonicalDoc = parseMarkdown(canonicalMarkdown);

  const sanitizeMarks = (marks: readonly Mark[]): readonly Mark[] =>
    marks.filter((mark) => {
      if (mark.type.name !== "link") return true;
      if (isSafeLink(mark.attrs.href as string)) return true;
      warnings.add("unsafe_link_removed");
      return false;
    });

  const sanitizeNode = (node: PMNode): PMNode => {
    if (node.isText) return markdownSchema.text(node.text ?? "", sanitizeMarks(node.marks));

    if (node.type.name === "image") {
      warnings.add("image_loading_disabled");
      const alt = (node.attrs.alt as string | null) ?? "image";
      return markdownSchema.text(`[image: ${alt}]`);
    }

    if (
      (node.type.name === "opaque_block" || node.type.name === "opaque_inline") &&
      node.attrs.kind === "html"
    ) {
      warnings.add("raw_html_escaped");
      return node.type.create({ ...node.attrs, raw: escapeHtml(node.attrs.raw as string) });
    }

    const children: PMNode[] = [];
    node.forEach((child) => {
      children.push(sanitizeNode(child));
    });
    return node.type.create(node.attrs, Fragment.fromArray(children), sanitizeMarks(node.marks));
  };

  const safeDoc = sanitizeNode(canonicalDoc);
  return { markdown: renderMarkdownDoc(safeDoc), warnings: [...warnings] };
}
