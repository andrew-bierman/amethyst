# Markdown compatibility and recovery

Amethyst stores structured collaborative state, but canonical section output is Markdown. The
compatibility promise is semantic, not byte-for-byte: supported constructs may be normalized by the
serializer while retaining their meaning. Collaboration metadata (identity, permissions, presence,
claims, CRDT history) is never embedded in canonical Markdown.

## Compatibility matrix

| Construct | Canonical behavior | Browser preview behavior |
|---|---|---|
| Paragraphs, headings, emphasis, strong, links, blockquotes, rules | Parsed structurally and canonicalized | Rendered; unsafe link schemes are removed |
| Ordered and unordered lists | Parsed structurally and canonicalized | Rendered |
| GFM task lists and strikethrough | Parsed structurally and canonicalized | Rendered |
| GFM tables and alignment | Parsed structurally and canonicalized | Rendered |
| Inline and fenced code | Parsed structurally and canonicalized | Rendered as inert code |
| Images | URL, alt text, and title are retained canonically | Network loading is disabled; alt text is shown |
| YAML frontmatter | Preserved as an opaque block | Shown as non-executable source |
| Raw HTML, including SVG | Preserved verbatim as opaque block/inline content | HTML delimiters are escaped; raw HTML must remain disabled in the renderer |
| `:::` custom containers | Preserved verbatim as an opaque block | Shown as source unless a future renderer explicitly supports the extension |
| Unknown syntax parsed as ordinary Markdown text | Preserved as text under Markdown canonicalization | Rendered as text |

The fixture suite in `test/fixtures/markdown-compatibility.json` is the executable source of examples.
Adding support or changing a classification requires updating both the fixture and this matrix.

## Concurrent edits

- Edits are computed against the exact `baseVersion` the participant read.
- Disjoint changes are rebased and converge, including changes submitted after an offline interval
  while their base remains inside the retention window.
- Identical concurrent intent is treated as already satisfied.
- Directly overlapping changes are not guessed. The update returns status `conflict`, code
  `overlapping_changes`, recovery action `re_read_and_retry`, and the current Markdown/base version.
  The live document is not mutated and no change event is emitted.
- A base older than the retained history fails with `BaseVersionTooStaleError`. The participant must
  re-read and deliberately retry; Amethyst never clamps an edit onto a version the participant did
  not see.

## Browser trust boundary

Canonical export and browser presentation are separate projections. `projectMarkdownForBrowser`
escapes opaque HTML, removes unsafe link schemes, and disables all image loading while retaining the
canonical source unchanged. A browser client must additionally render with raw HTML disabled and a
restrictive Content Security Policy. This projection is defense in depth for the future web client;
it is not a replacement for the renderer and CSP controls required by that client.
