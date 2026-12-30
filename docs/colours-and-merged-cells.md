# Coloured text, underline and merged cells

A page keeps the colour of its text and its background, underline, merged table cells, cell fills and line breaks inside a cell: in
the stored Markdown, for agents, in the Word export and in pages imported from Confluence.

## Coloured text

Markdown has no colour, so a coloured run is stored inside the tag every browser reads. Markdown works inside it.

```markdown
Due <span style="color: red">**tomorrow**</span>, <span style="background-color: yellow">not today</span>
```

| Rule | Why |
|---|---|
| A colour is one of `gray`, `brown`, `red`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink` | The editor's palette has a shade of each for the light and the dark theme, so the text stays readable in both |
| Any other colour becomes the nearest of these on save; nearly black, white or grey text becomes ordinary text | Text pasted or imported from elsewhere often carries the "black" of its old page |
| The tag goes around each run of one colour, outside emphasis and links | One canonical form, so opening and saving a page changes nothing |
| A colour given to a whole block goes to its text and to the blocks nested in it | Markdown has no place for the properties of a block |

## Underline

Underlined text is stored as `<u>text</u>`, by the same rules: a tag around each run, outside emphasis and links and inside
the tag of a colour.

## Tables

A table stays a Markdown table with pipes unless it has something pipes cannot hold: a merged cell, a cell with a fill, or
a line break inside a cell. Then it is stored as HTML.

```html
<table>
<tr><th>Stage</th><th>State</th></tr>
<tr><td rowspan="2">May</td><td style="background-color: green">Done</td></tr>
<tr><td>First line<br>second line</td></tr>
</table>
```

| Rule | Why |
|---|---|
| Each row on its own line, no blank line inside | A blank line ends HTML in Markdown; a row per line keeps version diffs readable |
| Inline HTML in the cells (`strong`, `em`, `u`, `s`, `code`, `a`, `br`, `span` with a colour) | Markdown is not read inside HTML |
| `th` only for whole rows at the top and whole columns at the left, without cells merged down in those columns | The editor has no other header cells. The import turns them into bold text; written by hand, they become ordinary cells |
| No row that merged cells cover whole | The editor would give such a row a cell of its own |

## How it works

BlockNote reads both forms but writes neither. The editor (`web/src/editor/markdown.ts`) and the server's normalization
(`server/src/markdown.ts`) write a document through `writeDocument` (`server/src/content/document.ts`), which adds what
BlockNote leaves out: collapsible blocks, tables (`content/tables.ts`), colours (`content/colors.ts`), underline (`content/inline-tags.ts`) and
[image widths](image-size.md). A document without them is written as before.

| Where | What |
|---|---|
| Editor | The palette button of the toolbar colours text. Select several cells to merge them, their texts becoming the lines of one cell; the menu of a cell splits it or fills it |
| Read mode | A table with merged cells is not sorted in place. Its expanded view repeats the text of a merged cell in every row and column it covers, so sorting and search keep it. Copy and CSV give that text once, in its first position |
| Search, section names and change marks | They read the text without the tags |
| Links between pages | A link in an HTML cell counts as a link of the page |
| Word export | Colours, underline, fills and merged cells are kept |
| Print and PDF | Black on white, as every page |
| Agents | `content_guide` documents both forms |
| Confluence import | Text colours, underline, `status` colours, cell fills and merged cells. Lists, nested tables and expands in a cell become lines of text. Grey header cells are the default look of Confluence and get no fill |
| Comments | They show no HTML, so an imported comment keeps neither |
| Pasted tables | A table pasted from Excel, Word or Google still gets its merged cells split, and pasted text its colour removed |

## A tag as text

`<u>` or `<span …>` without a counterpart, or typed in the editor as text, is stored as `&lt;u>` and shown as `<u>`
(`server/src/content/literal-tags.ts`). Taken for a tag, it would underline the rest of the page.

## Marks as text

Text that Markdown would read as marks is stored with a backslash before the character
(`server/src/content/text-escapes.ts`): `600\*18\*12/365`, `\_\_init\_\_`, `` \`code\` ``, `1\. ` or `\- ` at the start
of a line. A line of `=` after a line break gets a zero-width space before it, as `=` has no escape. Read back unescaped, a formula would turn italic and a numbered line into a list on the next save. Only
what the editor's parser would take for a mark is escaped: `2 * 3`, `snake_case` and `~5` stay as they are. The
callout marker of a quote (`> [!NOTE]`) and code are left alone. Search, previews, headings and reading time read the
text without the backslashes. An imported page whose text was once read as marks gets it back on an import with
`--reconvert`.
