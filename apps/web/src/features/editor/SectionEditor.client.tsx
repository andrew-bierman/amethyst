import { defaultValueCtx, Editor, rootCtx } from "@milkdown/kit/core";
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react";
import { useEffect, useRef } from "react";

function SectionEditor(props: { markdown: string; disabled: boolean; onChange: (markdown: string) => void }) {
  const latest = useRef(props.onChange);
  useEffect(() => {
    latest.current = props.onChange;
  }, [props.onChange]);
  useEditor(
    (root) =>
      Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, root);
          ctx.set(defaultValueCtx, props.markdown);
          ctx.get(listenerCtx).markdownUpdated((_ctx, markdown, previous) => {
            if (markdown !== previous) latest.current(markdown);
          });
        })
        .use(commonmark)
        .use(gfm)
        .use(listener),
    [props.markdown],
  );
  return (
    <div className={props.disabled ? "editor disabled" : "editor"} aria-disabled={props.disabled}>
      <Milkdown />
    </div>
  );
}

export function MilkdownSectionEditor(props: Parameters<typeof SectionEditor>[0]) {
  return (
    <MilkdownProvider>
      <SectionEditor {...props} />
    </MilkdownProvider>
  );
}
