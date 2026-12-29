# Page templates

A template is the text of a sample page, offered when someone creates a page.

| | Template of a space | Template of the whole wiki |
|---|---|---|
| Offered in | Its space | Every space |
| Read by | Everyone with read on the space; access to single pages is not enough | Everyone, except agent tokens limited to certain pages |
| Changed by | Admins of the space | Workspace admins |

- **Make one:** open the sample page, then "Save as template" in its menu. The same dialog replaces the text of a template
  that exists; to change a template, make a page from it, edit the page and save it in its place.
  A template is read by the rules above, not by those of the sample page: the dialog warns when the page, or one above it, is
  closed to someone.
- **Use one:** choose it in "New page". The page gets the text and becomes an ordinary page: a later change of the template
  does not reach it. Links of the sample to its own sections lead to those of the new page.
- **Manage them:** "Page templates" among the tools of the space page changes names and descriptions and deletes templates.

## Files

A template keeps the files of the sample page that its text shows, so it still works after the page is deleted. A file
attached to another page is not taken along: the link to it stays and opens for those who can read that page. Table
`page_templates` lists the files with their hashes in `files`, and `collectBlobs` (`server/src/storage.ts`) keeps the bytes a
template needs. Each page made from the template gets files of its own that share those bytes and count towards the quota of
its space. Studio diagrams are links: the page shows the same diagram, to those who may see it.

## Agents

`list_templates` and `read_template` show the templates; `create_page` takes `templateId`. With `contentMd` as well, the
agent's text is used and only the files of the template that text shows are copied.
