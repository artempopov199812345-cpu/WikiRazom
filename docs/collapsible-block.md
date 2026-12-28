# Collapsible block

A block with a one-line title and a body that the reader opens on demand: long procedures, FAQ answers, reference
tables, examples. The body holds any blocks (paragraphs, lists, tables, images, callouts, code, charts, other
collapsible blocks). Collapsible blocks round-trip through the stored Markdown, the editor, agents (MCP) and search,
and the Confluence import turns the `expand` macro into one.

## Markdown form

The GitHub form, which GitHub, GitLab and most Markdown viewers render, and which agents already know:

```markdown
<details>
<summary>How to request access</summary>

Body: any Markdown blocks, written by the same rules as the rest of the page.

- including lists
- and nested collapsible blocks

</details>
```

| Rule | Why |
|---|---|
| `<details>`, `<summary>…</summary>` and `</details>` on their own lines; a blank line after `</summary>` and before `</details>` | CommonMark reads the body as Markdown only between blank lines |
| The title is one line of inline HTML: text with `<` (and an `&` that would start a character reference) escaped; bold, italic, underline, strike, code and links as `<strong>`, `<em>`, `<u>`, `<s>`, `<code>`, `<a href>` | Markdown is not read inside `<summary>` |
| Nesting is allowed | The body is written by the same rules |
| `<details open>` and the one-line opening `<details><summary>…</summary>` are read too; saving writes the form above | Open or closed is the reader's state, not the page's |
| Inside a code fence the tags are text | As for every other construct |

## How it works

The editor holds a collapsible block as BlockNote's stock `toggleListItem`. BlockNote reads the form above from
Markdown, but writes a toggle as a bullet with an indented body, which the next load reads as a list. So documents are
written through `writeMarkdown` (`server/src/content/collapsible.ts`): it writes each toggle itself, its body
recursively, and hands every run of other blocks to BlockNote. A document without toggles is serialized in one call, as
before. The module is pure, so the editor (`web/src/editor/markdown.ts`) and the server's
canonical normalization (`server/src/markdown.ts`, also in the worker threads) run the same code, and opening and
saving a page changes nothing.

| Where | What |
|---|---|
| Editor | «Згортка» in the slash menu, the insert menu and the block type select. `flattenForMarkdown` keeps every child of a toggle as its body. BlockNote's toggle headings are left out of the slash menu: they have no Markdown form and would be saved as plain headings |
| Sections (`content/markdown-scan.ts`, `sections.ts`) | A heading inside a body is not a section of the page: a section holds the block whole. A section body, an insert or a find-and-replace that leaves `<details>` and `</details>` unpaired is refused, as an open code fence is |
| Agents | `content_guide` documents the form; `validate_content` reports an unclosed block, a stray `</details>` and a missing `<summary>` (`bad_collapsible`); `insert_collapsible` builds a block from a plain title and a Markdown body |
| Search and excerpts | The tags are dropped; the title and the body are indexed |
| Confluence import (`import/confluence/macros.ts`) | `expand` becomes a collapsible block with its `title`, or "Розгорнути" / "Expand" in the workspace language; an expand without a body is dropped |

## Not done

- Toggle headings (BlockNote's `isToggleable` on a heading): their natural form is a `<summary>` holding a heading,
  which other viewers render inconsistently.
- A "collapse section" action on a heading that wraps the heading's section.
