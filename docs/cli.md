# Command-line client

`tools/cli` is a small client over the public REST contract and the TypeScript SDK. It brings a Markdown draft into Amethyst as a sectioned document and writes the reviewed result back out as one Markdown file. It has no dependencies of its own, so it runs from a checkout without an install step:

```sh
bun tools/cli/bin.ts --help
```

The examples below assume `alias amethyst='bun tools/cli/bin.ts'`.

## Credentials

The CLI reads credentials only from the environment. There is no flag for the API key, and the key is never printed.

| Variable | Value |
|---|---|
| `AMETHYST_URL` | Worker origin, for example `https://amethyst.example`. HTTPS is required except on loopback. |
| `AMETHYST_AGENT_ID` | Agent label the API key was issued to |
| `AMETHYST_API_KEY` | Agent API key |
| `AMETHYST_TENANT_ID` | Organization ID. Omit it only for legacy private-beta keys. |

[Agent and SDK onboarding](agent-onboarding.md) explains how to obtain a key.

## Commands

| Command | Result |
|---|---|
| `docs` | Document IDs and titles, tab separated |
| `sections <docId>` | Section IDs and titles in document order |
| `status <docId>` | Current section claims and participant presence |
| `export <docId> [-o file]` | Canonical Markdown on stdout or in the file, and its revision on stderr |
| `import <file> [--title t] [--operation-id id]` | The new document's ID on stdout, and per-section progress on stderr |
| `invite <docId> [--role r] [--expires d] [--label l]` | A one-time browser invite token on stdout. Defaults: `viewer`, `1h`, `cli-invite`. |

Add `--json` to print the result as JSON on stdout. Error messages always go to stderr as text.

Treat an invite token as a secret: do not run `invite` where stdout is kept in a shared log.

`docs`, `sections` and `export` work with any role on the document. `status` needs the editor or owner role, and `invite` needs the owner role. Without the role, the server answers as if the document did not exist (exit code 4).

## How import splits a file

- The leading H1 becomes the document title when it is the only H1. Otherwise pass `--title`. A `--title` value replaces that H1.
- The file is split at the shallowest heading level that repeats, or at the only level present. A heading shallower than that level also starts a section. Deeper headings stay in their section's body.
- YAML frontmatter and any text before the first section heading go into an `Overview` section.
- Only ATX (`#`) headings are recognized. Underlined headings stay in the body, as do heading-like lines in fenced code, HTML comments, and `:::` containers.
- A link definition such as `[rfc]: https://…` is copied into each section that uses it, because sections are parsed independently.
- When H1s are the section headings, nested headings move down one level so they stay below the H2 that export writes for each section title.

Export is the canonical projection plus a final newline. Every section title is an H2, the document title is not included, and Markdown may be normalized as described in [Markdown compatibility](markdown-compatibility.md). An exported file therefore preserves meaning, not the original bytes.

## Resuming an import

An import makes several requests. If one fails after the document may have been created, the CLI prints an operation ID. Run the same command again with `--operation-id <id>` and an unchanged title to continue in the same document. Sections that already have content are reported as `existing` and never overwritten. The command stops if the document's sections do not match the file.

An operation ID is 1 to 128 letters, digits, `.`, `_`, `:` or `-`, starting with a letter or digit. The server refuses to reuse one with a different title and reports that as a retryable `internal` error (exit code 7); retrying with the original title is what resolves it.

The server limits the number of sections in a document and the size of each section (100 sections and 256 KiB in the checked-in configuration). An import that exceeds a limit stops part-way with exit code 6, and resuming it with the same file stops at the same place.

A section is reported as `conflict`, and the command exits with code 5, when another participant edited it during the import. Read that section and apply the text deliberately.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Local failure, such as an unreadable file |
| 2 | Invalid arguments or missing configuration |
| 3 | Credentials were rejected or lack permission |
| 4 | The document does not exist or this agent cannot access it |
| 5 | Conflict: content changed, or an import was not fully applied |
| 6 | The request or the file was rejected, for example because it is empty or too large |
| 7 | The service is unavailable or returned an unusable response |

## Export into a repository from CI

This GitHub Actions job writes a reviewed document into the repository that will implement it. Give the key's agent the `viewer` role: export needs no more.

```yaml
name: Sync plan
on:
  workflow_dispatch:

permissions:
  contents: write

jobs:
  export:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/checkout@v4
        with:
          repository: your-org/amethyst
          token: ${{ secrets.AMETHYST_REPO_TOKEN }}
          path: .amethyst
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: .amethyst/package.json
      - name: Export the plan
        env:
          AMETHYST_URL: ${{ vars.AMETHYST_URL }}
          AMETHYST_AGENT_ID: ${{ vars.AMETHYST_AGENT_ID }}
          AMETHYST_TENANT_ID: ${{ vars.AMETHYST_TENANT_ID }}
          AMETHYST_API_KEY: ${{ secrets.AMETHYST_API_KEY }}
          DOC_ID: ${{ vars.AMETHYST_DOC_ID }}
        run: |
          mkdir -p docs
          bun .amethyst/tools/cli/bin.ts export "$DOC_ID" --output docs/plan.md
      - name: Commit when it changed
        run: |
          git add docs/plan.md
          git diff --cached --quiet && exit 0
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git commit -m "📝 Sync plan from Amethyst"
          git push
```
