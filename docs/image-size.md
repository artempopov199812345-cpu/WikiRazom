# Image width

An image a person resizes in the editor keeps its width: in the stored Markdown, for agents, in the Word export and in
pages imported from Confluence.

## Markdown form

Markdown has no size for an image, so one with a width is stored as the HTML tag GitHub reads. An image without a width
stays `![alt](address)`.

```markdown
<img alt="Order flow" src="/api/attachments/<id>" width="300">

<figure><img alt="Order flow" src="/api/attachments/<id>" width="300"><figcaption>As of May</figcaption></figure>
```

| Rule | Why |
|---|---|
| A paragraph of its own, with a blank line before and after | The editor keeps an image only as a block; an image inside a line of text is dropped, in this form as in the Markdown one |
| `width` in whole pixels; no height | The height follows from the picture. A width above the text column is shown at the column's width |
| Attributes in the order `alt`, `src`, `width`, with `"`, `<`, `>` and `&` escaped | One canonical form, so opening and saving a page changes nothing |

## How it works

BlockNote reads the width of this form (`previewWidth` of the image block) but writes every image without one. The
editor (`web/src/editor/markdown.ts`) and the server's normalization (`server/src/markdown.ts`) therefore serialize
through `withImageWidths` (`server/src/content/images.ts`): BlockNote gets a placeholder for each sized image, and the
image's own form goes back into the text it returns. A document without sized images is written as before.

| Where | What |
|---|---|
| Search and excerpts | `plainImages` turns the tag into `![alt](address)` first, so the alternative text is indexed and the tag is not |
| Word export | The picture is drawn at its width, with the caption under it |
| Agents | `content_guide` documents the form |
| Confluence import | `ac:width` becomes the width. Confluence often stores only `ac:height`: the width follows from the pixel size of the attached file |
| Comments | They show no HTML, so an imported comment keeps its images without a width |
