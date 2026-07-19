/* biome-ignore-all lint/suspicious/noArrayIndexKey: preview rows are inert and hold no component state */
import type { ReactNode } from "react";

function inline(value: string): ReactNode {
  return value.split(/(https?:\/\/[^\s)]+)/g).map((part, index) => {
    if (!/^https?:\/\//.test(part)) return part;
    try {
      const url = new URL(part);
      return (
        <a key={`${part}-${index}`} href={url.href} rel="noreferrer noopener" target="_blank">
          {part}
        </a>
      );
    } catch {
      return part;
    }
  });
}

/** A deliberately small renderer: React escapes all stored text and only http(s) URLs become active. */
export function SafeMarkdownPreview({ markdown }: { markdown: string }) {
  let fenced = false;
  return (
    <article className="safe-preview" aria-label="Safe rendered preview">
      {markdown.split("\n").map((line, index) => {
        if (line.startsWith("```")) {
          fenced = !fenced;
          return <hr key={index} />;
        }
        if (fenced)
          return (
            <pre key={index}>
              <code>{line}</code>
            </pre>
          );
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
          const Tag = `h${heading[1]!.length}` as keyof React.JSX.IntrinsicElements;
          return <Tag key={index}>{inline(heading[2]!)}</Tag>;
        }
        const item = /^[-*+]\s+(.*)$/.exec(line);
        if (item)
          return (
            <div className="preview-list" key={index}>
              • {inline(item[1]!)}
            </div>
          );
        if (line.startsWith("> ")) return <blockquote key={index}>{inline(line.slice(2))}</blockquote>;
        return line ? <p key={index}>{inline(line)}</p> : <br key={index} />;
      })}
    </article>
  );
}
