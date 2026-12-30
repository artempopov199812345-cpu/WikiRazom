# Confluence import: design

Status: spaces, the page tree, text, labels, attachments, permissions (`--permissions`, `--users`, `--user-map`), repeat
runs, the report, the dry run and the CLI are implemented. The space export ZIP and space permissions on Cloud are not yet.

## Goal

Move a team's knowledge base from Atlassian Confluence (Server, Data Center or Cloud) into WikiRazom: spaces, the page tree,
page text, attachments, internal links, labels and access restrictions. The import is repeatable: a second run updates what
changed in Confluence and never creates duplicates. The importer is generic: nothing in it is specific to one company.

Out of scope: page history (only the current version is imported), blog posts, Confluence templates, user avatars, app
(plugin) data. Each can be added later on the same mapping table.

## Sources

| Source | Reaches | Use |
|---|---|---|
| **REST API v1** (`/rest/api/…`, Cloud: `/wiki/rest/api/…`) | Server/DC 6.0+, Cloud | Default. Works against a live instance, incremental, reads restrictions |
| **Space export ZIP** (XML: `entities.xml` + `attachments/`) | Server/DC, Cloud | Phase 2. Offline import when the instance cannot be reached |

Database access is not a source: it ties the importer to one schema version and one DBMS.

REST calls used:

| Call | For |
|---|---|
| `GET /rest/api/space/{key}` | space name and description |
| `GET /rest/api/content?spaceKey=…&type=page&status=current&expand=…` (paged) | pages of a space |
| `GET /rest/api/content/search?cql=…` (paged) | selection by CQL |
| `GET /rest/api/content/{id}?expand=body.storage,version,ancestors,space,metadata.labels,history` | one page |
| `GET /rest/api/content/{id}/child/attachment?expand=version` (paged) + `_links.download` | attachments |
| `GET /rest/api/user?key=…` (Server/DC) or `?accountId=…` (Cloud) | display names of mentioned people, once per person |
| `GET /rest/api/content/{id}/restriction/byOperation` (plain first, as Server 6.x lists the people only so; again with `expand=restrictions.user,restrictions.group` when the lists are missing, as on Cloud) | page restrictions, when `--permissions` is on |
| `GET /rest/api/group/{name}/member` (paged) | members of a group named in a permission or restriction |
| `POST /rpc/json-rpc/confluenceservice-v2/getSpacePermissionSets` (Server/DC, no REST equivalent; checked on 6.14) | space permissions, when `--permissions` is on. Needs the space admin permission: without it, and on Cloud (no JSON-RPC), the space keeps the grants it has in WikiRazom and the summary says so |

Auth: Basic (user + password or Cloud API token) or Bearer (Data Center personal access token). Credentials come only from
environment variables (`CONFLUENCE_USER`, `CONFLUENCE_PASSWORD` or `CONFLUENCE_TOKEN`), never from arguments, and are never
logged. Requests: configurable concurrency (default 4), retries with backoff on network errors, 429 (honouring
`Retry-After`) and 5xx. Attachment downloads are accepted only from the base URL's origin.

## Running it

```sh
CONFLUENCE_USER=… CONFLUENCE_PASSWORD=… npm run import:confluence -w server -- \
  --url https://confluence.example.com --as admin@example.com \
  --space DOCS --space HR [--target DOCS=docs] [--pages ids.txt] [--cql "…"] \
  [--permissions] [--users existing|create] [--user-map users.csv] \
  [--dry-run --out ./import-preview] [--report ./import-report.jsonl] [--source-note] [--recreate-deleted] [--concurrency 4]
```

| Option | Meaning |
|---|---|
| `--url` | Confluence base URL (Cloud: `https://<site>.atlassian.net/wiki`) |
| `--as` | Email of a WikiRazom workspace admin. Every write runs as this user through the services layer, with the usual permission checks and audit rows |
| `--space KEY` (repeatable) | Import these spaces |
| `--pages FILE` | Import only the listed Confluence page ids (one per line), plus their ancestors so the tree stays whole |
| `--cql` | Import the pages a CQL query returns, plus their ancestors |
| `--target KEY=key` | Target WikiRazom space key. Default: the Confluence key made safe (`[A-Za-z0-9_-]{1,32}`), created if missing |
| `--permissions` | Import space permissions and page restrictions (below). Off by default: imported pages inherit the target space's grants |
| `--users` | `existing` (default): restrictions name only users that already exist in WikiRazom, others are reported. `create`: missing users are created without a usable password; they sign in through OIDC or after an admin sets a password |
| `--user-map FILE` | CSV `confluence_user,email` for instances that hide emails (Cloud privacy settings) |
| `--dry-run` | Read and convert, write nothing. With `--out`, the converted Markdown is written as files for review |
| `--report` | JSON Lines report, one line per page (below) |
| `--source-note` | Put a `> [!NOTE]` line with the original URL at the top of each page (same as the Google Drive import). Off by default |
| `--recreate-deleted` | Create again the pages imported before and deleted in WikiRazom since |
| `--reconvert` | Convert again the pages unchanged in Confluence and not edited in WikiRazom, after the conversion improved (a new macro converter, say); a page whose text comes out the same keeps its version and is reported as skipped |
| `--retry-refused` | Try again the files the wiki refused before (type, size, antivirus), for instance after an admin allowed the type or raised the size limit |
| `--concurrency` | Requests to Confluence at once, default 4 |

With PGlite the wiki server must be stopped (one process per data directory). With PostgreSQL the import may run while the
server is up; the server indexes the new pages for search on its next sweep.

## Mapping

### Structure

| Confluence | WikiRazom |
|---|---|
| Space | Space (key, name, description) |
| Page tree (ancestors) | Page tree (`parent_id`, sibling order by Confluence `position` then title) |
| Space home page | Top-level page, pinned in the space |
| Labels | Page tags (up to 50 characters, de-duplicated without case) |
| Page title | Title (1–300 characters, trimmed) |
| Drafts, trashed pages, blog posts | Skipped |

### Text (storage format → canonical Markdown)

Storage format is XHTML with `ac:` and `ri:` elements. It is well-formed XML, so it is parsed as XML with saxes (HTML named
entities such as `&nbsp;` resolved through `entities`; both explicit server dependencies, already in the lockfile through
jsdom) and turned into Markdown, then passed through `normalizeMarkdown` so the stored text is exactly what the editor saves.

| Storage | Markdown |
|---|---|
| `h1`–`h6`, `p`, `strong`/`em`/`code`/`s`, `ul`/`ol`/`li`, `blockquote`, `hr`, `br` | Same constructs. `h1` becomes `##`: the page title is the top heading. A list the old editor left between the items of another one goes under the item before it |
| `pre`, `code` and `noformat` macros (CDATA body, `language` parameter) | Fenced code block |
| `table` | GFM table, its first row the header; a cell is one line. With `colspan`/`rowspan` or a cell fill it becomes an [HTML table](colours-and-merged-cells.md) that keeps the merged cells, the fills and the line breaks. Lists, nested tables and other blocks in a cell become lines of text; the page gets a `table-flattened` warning |
| `color` and `background-color` of a `style` | [Coloured text](colours-and-merged-cells.md) in the nearest colour of the wiki's palette. Shades that are nearly black, white or grey, which pasting leaves on ordinary text, are dropped |
| `ac:image` | Image, always a block of its own, as the editor keeps no image inside text: a paragraph, emphasis or link around it is split, and it follows a list item. An image in a heading, a checklist, a table cell or a quote follows that block (a cell keeps a link to the file in its place); the page gets an `image-moved` warning |
| `ac:task-list` | `- [ ]` / `- [x]` checklist |
| `ac:link` + `ri:page` | `[title](/p/<id>)` when the target is imported; otherwise a link to the original Confluence URL and a warning |
| `ac:link` + `ri:attachment` | `[file](/api/attachments/<id>)` |
| `ac:link` + `ri:user` | A mention of the person; without an account in the wiki, their display name as text |
| `ac:link` + `ri:url`, `a href` | `[text](url)` |
| `ac:image` + `ri:attachment` / `ri:url` | `![alt](/api/attachments/<id>)` / `![alt](url)`; one that was resized keeps its width as [`<img … width>`](image-size.md). Confluence often stores a height alone: the width then follows from the pixel size of the file, and stays unset when the file is not in the wiki |
| `ac:emoticon` | Emoji |
| `ac:inline-comment-marker` | Its text |

Macros (`ac:structured-macro`), through a registry so a team can add converters for its own apps:

| Macro | Markdown |
|---|---|
| `info`, `tip`, `note`, `warning` | `> [!NOTE]`, `> [!TIP]`, `> [!WARNING]`, `> [!CAUTION]` (Confluence `note` is the yellow box, `warning` the red one); the `title` parameter becomes a bold first line |
| `panel` | `> [!NOTE]` with the title |
| `expand` | Collapsible block (`<details>`, see [collapsible-block.md](collapsible-block.md)) titled with the `title` parameter, or "Розгорнути" / "Expand" in the workspace language when it has none; an empty one is dropped |
| `code`, `noformat` | Fenced code block |
| `toc`, `children`, `pagetree`, `anchor` | Dropped: WikiRazom shows headings and subpages itself |
| `view-file`, `viewpdf`, `viewdoc`, `viewxls`, `viewppt`, `multimedia` | Link to the attachment |
| `widget` (embedded video or page) | Link to its address |
| `attachments` | List of links to the page's attachments |
| `lref-gdrive-file` (Google Drive for Confluence) | Link to the file in Google Drive, which read mode shows as a card (see [google.md](google.md)) |
| `status` | `**TEXT**` on a background of the `colour` parameter |
| `excerpt` | Its body |
| `include`, `excerpt-include` | Link to the included page |
| `jira` | Link to the issue |
| `details` | Its body (a table) |
| `section`, `column` | Bodies one after another |
| `recently-updated`, `contentbylabel`, `blog-posts`, `contributors`, `change-history` | Dropped with a warning: lists Confluence builds when the page is viewed (WikiRazom keeps its own page history) |
| `signature` (Digital Signature app) | Dropped with a warning; with `--directory` the block becomes the page's acknowledgement (see "Signatures") |
| Any other macro | `> [!WARNING]` "Macro *name* was not imported" with a link to the original page; the page gets a warning |

### Attachments

The current version of each attachment of an imported page is downloaded and stored through `uploadAttachment`, so the
usual type allowlist, content signature check, size limit (`content.maxUploadMb`) and antivirus apply. A refused file is
reported and the page links to the original URL instead. Equal files are stored once (attachments are keyed by SHA-256).

### Permissions (`--permissions`)

| Confluence | WikiRazom |
|---|---|
| Group | Group with the same name (created if missing); members are the imported users |
| Group of all users (`confluence-users`, `users`) | The built-in "everyone" group |
| Space permission *view* | Space grant `read` |
| Space permission *add page* / *edit* | Space grant `edit` |
| Space admin | Space grant `admin` |
| Anonymous access | Not imported (WikiRazom has none); reported |
| Page *view* restriction (inherited by descendants in Confluence) | On the page: `none` for "everyone" and, for each listed person who could see the page before, the level they had there. Nested view restrictions narrow each other. WikiRazom grants already apply to the subtree |
| Page *edit* restriction (not inherited in Confluence) | On the page: what reaches it from above, capped at `comment` for everyone, and the level from above for the listed people. Because WikiRazom grants apply to the subtree, a direct child of the page gets the uncapped grants copied onto it |

How it is computed (`permissions.ts`): a context is the set of grants of one node, read as the permission engine reads it
(a person's own grant, then a deny of any of their groups, then the best of their groups). Walking the tree, each page
gets the context its restrictions make out of its parent's; grants are written only where that differs from what already
reaches the page, so most pages hold none. A restriction never gives anyone more than they had above it.

A group in a page restriction stands for the people in it at import time: each member gets a grant of their own. A
group grant next to the "everyone" deny would lose to it, because a group deny wins over other group grants on a node.
Groups in space permissions stay groups. A person's own space permission is raised to the best of their groups': in
Confluence permissions add up, in the wiki a person's own grant hides their groups'.

People are matched by email: the one Confluence gives, the `--user-map` entry, or the user name when it is an address
(Server sites that sign in by email). People without an account are reported (or created with `--users create`); they
get no access. A restriction list Confluence cut at its page size (200) is reported: it can only leave people out.

The grants are set again on every run with `--permissions` (only the ones that differ). Grants are never removed: a
restriction lifted in Confluence, or a grant someone added in WikiRazom, stays until an admin changes it. A page or space
holding a grant Confluence does not give is reported as `grant-not-in-confluence`, for an admin to review. A page whose
grants cannot be set is shut to everyone until a later run sets them.

When the space has no grants (its Confluence permissions could not be read and nobody set any in WikiRazom), page
restrictions are left out and reported: only admins see such a space. Set its grants, then run the import again.

A page whose restrictions could not be read, or came without their user and group lists, is not created, nor is anything
below it: nothing Confluence hides is shown, not even a title or a file. It is reported as `failed` and done on the next run.

A space permission holder the wiki cannot take (a group Confluence does not list the members of, say) is left out and
counted as `permission-holder-skipped`; a person the wiki refuses an account to (an address outside the allowed domains) is
reported as unknown. A disabled account counts as existing: it is never recreated and not added to groups. Agents in a
group named like a Confluence group stay in it. `--users` and `--user-map` need `--permissions`.

### People from the database (`--directory`)

The REST API shows no password and, to anyone but a space admin, no space permission; Server sites that sign in by user
name show no email either. On Server and Data Center an operator with read access to Confluence's database exports
people, group members and permissions once, and passes the file with `--directory FILE`:

```sh
mysql --default-character-set=utf8mb4 -N -B -r confluence < export.sql > directory.jsonl   # then keep the file private
```

`export.sql` for MySQL (checked on Confluence 6.14 with MySQL 5.7; other databases need the same three selects with their
JSON function):

```sql
SELECT JSON_OBJECT('kind', 'user', 'username', u.user_name, 'userKey', m.user_key, 'email', u.email_address, 'name', u.display_name,
                   'active', u.active, 'credential', u.credential, 'lastLogin', DATE_FORMAT(l.SUCCESSDATE, '%Y-%m-%dT%H:%i:%s'))
  FROM cwd_user u
  JOIN cwd_directory d ON d.id = u.directory_id AND d.active = 'T'
  JOIN cwd_app_dir_mapping ad ON ad.directory_id = u.directory_id
  JOIN user_mapping m ON m.lower_username = u.lower_user_name
  LEFT JOIN logininfo l ON l.USERNAME = m.user_key
 WHERE NOT EXISTS (SELECT 1 FROM cwd_user u2 JOIN cwd_directory d2 ON d2.id = u2.directory_id AND d2.active = 'T'
                     JOIN cwd_app_dir_mapping ad2 ON ad2.directory_id = u2.directory_id
                    WHERE u2.lower_user_name = u.lower_user_name AND ad2.list_index < ad.list_index)
UNION ALL
SELECT JSON_OBJECT('kind', 'member', 'group', g.group_name, 'username', u.user_name)
  FROM cwd_membership ms
  JOIN cwd_group g ON g.id = ms.parent_id
  JOIN cwd_user u ON u.id = ms.child_user_id
  JOIN cwd_directory d ON d.id = u.directory_id AND d.active = 'T'
  JOIN cwd_app_dir_mapping ad ON ad.directory_id = u.directory_id
 WHERE NOT EXISTS (SELECT 1 FROM cwd_user u2 JOIN cwd_directory d2 ON d2.id = u2.directory_id AND d2.active = 'T'
                     JOIN cwd_app_dir_mapping ad2 ON ad2.directory_id = u2.directory_id
                    WHERE u2.lower_user_name = u.lower_user_name AND ad2.list_index < ad.list_index)
UNION ALL
SELECT JSON_OBJECT('kind', 'permission', 'space', s.SPACEKEY, 'type', p.PERMTYPE, 'group', p.PERMGROUPNAME, 'username', m.username)
  FROM SPACEPERMISSIONS p LEFT JOIN SPACES s ON s.SPACEID = p.SPACEID LEFT JOIN user_mapping m ON m.user_key = p.PERMUSERNAME
UNION ALL
SELECT JSON_OBJECT('kind', 'favourite', 'username', m.username, 'pageId', CAST(cl.CONTENTID AS CHAR))
  FROM CONTENT_LABEL cl JOIN LABEL l ON l.LABELID = cl.LABELID JOIN user_mapping m ON m.user_key = cl.OWNER
 WHERE l.NAMESPACE = 'my' AND l.NAME = 'favourite' AND cl.CONTENTID IS NOT NULL
UNION ALL
SELECT JSON_OBJECT('kind', 'watch', 'username', m.username, 'pageId', CAST(n.CONTENTID AS CHAR), 'space', s.SPACEKEY)
  FROM NOTIFICATIONS n JOIN user_mapping m ON m.user_key = n.USERNAME LEFT JOIN SPACES s ON s.SPACEID = n.SPACEID
 WHERE n.SPACEID IS NULL OR COALESCE(n.CONTENTTYPE, 'page') = 'page' -- a watch on the blog alone is left out
UNION ALL
-- Digital Signature app: one record per signature block, kept by Confluence in Bandana.
SELECT JSON_OBJECT('kind', 'signature', 'value', b.BANDANAVALUE)
  FROM BANDANA b WHERE b.BANDANACONTEXT = '_GLOBAL' AND b.BANDANAKEY LIKE 'signature.%';
```

Only active user directories count, and of a person found in several, the one Confluence checks first. The file holds
password hashes: read it only from a private folder, and delete it after the import.

What the import does with it, before any page:

| In Confluence | In WikiRazom |
|---|---|
| A person (accounts sharing an email are one person: the name and password of the one used last) | An account with that email, name and password hash (Atlassian `{PKCS5S2}`; any other kind gets a random password). The first sign-in replaces the hash with scrypt. The password rules apply when the person next changes it |
| Deactivated, or no "can use" permission | The account is created disabled |
| `ADMINISTRATECONFLUENCE` or `SYSTEMADMINISTRATOR`, directly or through a group, on an account that may still sign in | Workspace administrator |
| A group with members | A group with the same members (an all-users group is the built-in "everyone") |
| Space permissions | Read from the file instead of JSON-RPC, so no space admin account is needed |
| User name or key in a restriction or space permission | Matched to its email through the file |
| A watch on a page or a space, the automatic ones included | The person follows the page, or the new pages of the space ([notifications.md](notifications.md)). Accounts disabled in the wiki are left out, and someone who stopped following in the wiki stays so |
| A page marked as favourite | The person's own favourite in the wiki, once they can read the page (a space without grants is for admins only) |

An account that is already in the wiki keeps its password; it becomes an administrator when the person was one in
Confluence, and is never demoted or disabled. A repeat run creates only who is new. Without `--space`, `--pages` and
`--cql` only people and groups are imported. The summary counts accounts created, kept, made admin, merged, and given a
random password.

### Pages the REST API keeps back (`--page-export`)

A restricted page is invisible through the REST API to anyone not on its view list, Confluence admins included, so an
import account cannot read it. On Server and Data Center such pages can come from the database instead:
`--page-export FILE` with the export below and `--attachments DIR`, the `attachments` folder in Confluence's home folder,
which the import only reads (mount it read-only). The exported pages, their restrictions, files and comments answer from
there; every other page, the spaces, people and links from the REST API as before. Within a space selection the
exported pages are added to the ones the API lists; a CQL selection cannot match them, `--pages` with their ids can.
Their restrictions need `--permissions`, as for any page, so they keep the access they had: without it the import
would open them to the space.

Set `@roots` to the pages to export: each comes with everything under it. The file holds the text of restricted pages:
keep it out of reach (`umask 077`) and delete it after the import.

```sql
SET SESSION group_concat_max_len = 16777216;
-- The pages to export, with everything under them.
SET @roots = '123456,234567';
-- Confluence keeps dates in its own time zone: this session must run in the same one.
SET @zone = @@session.time_zone;
SELECT GROUP_CONCAT(c.CONTENTID) INTO @pages FROM CONTENT c
 WHERE c.CONTENTTYPE = 'PAGE' AND c.PREVVER IS NULL AND c.CONTENT_STATUS = 'current'
   AND (FIND_IN_SET(c.CONTENTID, @roots) OR EXISTS (SELECT 1 FROM CONFANCESTORS a WHERE a.DESCENDENTID = c.CONTENTID AND FIND_IN_SET(a.ANCESTORID, @roots)));
SELECT JSON_OBJECT('kind', 'person', 'userKey', m.user_key, 'username', m.username,
                   'displayName', (SELECT u.display_name FROM cwd_user u WHERE u.lower_user_name = m.lower_username LIMIT 1))
  FROM user_mapping m;
SELECT JSON_OBJECT('kind', 'page', 'id', CAST(c.CONTENTID AS CHAR), 'spaceId', CAST(c.SPACEID AS CHAR), 'space', s.SPACEKEY, 'title', c.TITLE,
                   'position', c.CHILD_POSITION, 'version', c.VERSION,
                   'createdBy', c.CREATOR, 'created', DATE_FORMAT(CONVERT_TZ(c.CREATIONDATE, @zone, '+00:00'), '%Y-%m-%dT%H:%i:%sZ'),
                   'updatedBy', c.LASTMODIFIER, 'updated', DATE_FORMAT(CONVERT_TZ(c.LASTMODDATE, @zone, '+00:00'), '%Y-%m-%dT%H:%i:%sZ'), 'body', b.BODY)
  FROM CONTENT c JOIN SPACES s ON s.SPACEID = c.SPACEID
  LEFT JOIN BODYCONTENT b ON b.CONTENTID = c.CONTENTID AND b.BODYTYPEID = 2
 WHERE c.PREVVER IS NULL AND FIND_IN_SET(c.CONTENTID, @pages);
SELECT JSON_OBJECT('kind', 'ancestor', 'pageId', CAST(a.DESCENDENTID AS CHAR), 'id', CAST(a.ANCESTORID AS CHAR), 'title', c.TITLE, 'position', a.ANCESTORPOSITION)
  FROM CONFANCESTORS a JOIN CONTENT c ON c.CONTENTID = a.ANCESTORID
 WHERE FIND_IN_SET(a.DESCENDENTID, @pages);
SELECT JSON_OBJECT('kind', 'label', 'pageId', CAST(cl.CONTENTID AS CHAR), 'prefix', l.NAMESPACE, 'name', l.NAME)
  FROM CONTENT_LABEL cl JOIN LABEL l ON l.LABELID = cl.LABELID
 WHERE l.NAMESPACE <> 'my' AND FIND_IN_SET(cl.CONTENTID, @pages);
SELECT JSON_OBJECT('kind', 'restriction', 'pageId', CAST(s.CONTENT_ID AS CHAR), 'operation', s.CONT_PERM_TYPE, 'userKey', p.USERNAME, 'group', p.GROUPNAME)
  FROM CONTENT_PERM_SET s JOIN CONTENT_PERM p ON p.CPS_ID = s.ID
 WHERE FIND_IN_SET(s.CONTENT_ID, @pages);
SELECT JSON_OBJECT('kind', 'attachment', 'id', CAST(f.CONTENTID AS CHAR), 'pageId', CAST(f.PAGEID AS CHAR), 'title', f.TITLE, 'version', f.VERSION,
                   'mediaType', (SELECT p.STRINGVAL FROM CONTENTPROPERTIES p WHERE p.CONTENTID = f.CONTENTID AND p.PROPERTYNAME = 'MEDIA_TYPE' LIMIT 1),
                   'fileSize', (SELECT p.LONGVAL FROM CONTENTPROPERTIES p WHERE p.CONTENTID = f.CONTENTID AND p.PROPERTYNAME = 'FILESIZE' LIMIT 1))
  FROM CONTENT f
 WHERE f.CONTENTTYPE = 'ATTACHMENT' AND f.PREVVER IS NULL AND f.CONTENT_STATUS = 'current' AND FIND_IN_SET(f.PAGEID, @pages);
SELECT JSON_OBJECT('kind', 'comment', 'id', CAST(f.CONTENTID AS CHAR), 'pageId', CAST(f.PAGEID AS CHAR), 'parentId', CAST(f.PARENTCOMMENTID AS CHAR), 'version', f.VERSION,
                   'createdBy', f.CREATOR, 'created', DATE_FORMAT(CONVERT_TZ(f.CREATIONDATE, @zone, '+00:00'), '%Y-%m-%dT%H:%i:%sZ'),
                   'updatedBy', f.LASTMODIFIER, 'updated', DATE_FORMAT(CONVERT_TZ(f.LASTMODDATE, @zone, '+00:00'), '%Y-%m-%dT%H:%i:%sZ'), 'body', b.BODY,
                   'inline', (SELECT p.STRINGVAL FROM CONTENTPROPERTIES p WHERE p.CONTENTID = f.CONTENTID AND p.PROPERTYNAME = 'inline-comment' LIMIT 1),
                   'selection', (SELECT p.STRINGVAL FROM CONTENTPROPERTIES p WHERE p.CONTENTID = f.CONTENTID AND p.PROPERTYNAME = 'inline-original-selection' LIMIT 1),
                   'status', (SELECT p.STRINGVAL FROM CONTENTPROPERTIES p WHERE p.CONTENTID = f.CONTENTID AND p.PROPERTYNAME = 'status' LIMIT 1))
  FROM CONTENT f LEFT JOIN BODYCONTENT b ON b.CONTENTID = f.CONTENTID AND b.BODYTYPEID = 2
 WHERE f.CONTENTTYPE = 'COMMENT' AND f.PREVVER IS NULL AND f.CONTENT_STATUS = 'current' AND FIND_IN_SET(f.PAGEID, @pages);
```

A file is read from `ver003/<space>/<page>/<attachment id>/<version>`, where the space and page folders are Confluence's
hashed layout of their ids; a file gone from the disk is reported as missing, as from the API. A file in a folder the import
may not read is reported as such and tried again on the next run: give the import read access to the folder (its owner's group, say).

### Authors and dates

The wiki writes as the `--as` admin at the time of the import; `server/src/import/attribution.ts` then puts the Confluence
people and times on what the import wrote, so the page history and lists read as they did in Confluence:

- the page's creator and creation time, and its first revision, get the Confluence creator and date;
- the page's last editor and time, and the revision this Confluence version became, get its author and date, while that
  revision is still the page's latest (a page edited in the wiki since keeps its editor);
- a person without an account leaves the admin in place and is reported as unknown.

This runs on every import of a live page, unchanged ones included, and writes only what differs. The audit log still
names the admin who imported. The original URL stays in the mapping table.

### Signatures

The Digital Signature app keeps one record per signature block: the page, the text signed, who signed when, and who
was asked and has not signed. A new revision of a block is a new record, so a page may have several. With `--directory`
each imported page's blocks become its acknowledgement (docs/API.md, "Acknowledgement"):

- everyone a block asked, signed or not, is asked; people without an account are reported as unknown;
- each signature is a mark carried over (`imported`) with its time and the text of its block, so a person who signed
  several revisions has several marks; a repeat run adds only new ones;
- the request reads like the latest signed block;
- the import turns acknowledgement on and asks people only on a page nobody has set it up for or turned it off in
  WikiRazom (the audit log tells): such a page stays as it is, and later imports add only new signatures.

The app writes times with the short zone name of the Confluence server ("EEST"); `--time-zone` gives that zone (IANA,
e.g. `Europe/Kyiv`, UTC by default), so they are read right across daylight saving. A record the import cannot read is
counted as `signature-unreadable`, and so is one with a signing time the import cannot read.

### Comments

Every comment of a live page is read on each run (a new comment does not change the page's version) and the ones not
imported before are added, oldest first, by their authors and at their times (`attribution.ts`), resolved when they were
resolved in Confluence. An inline comment is anchored on the text it was made on. A reply joins
the thread of the comment it answers, one imported before the wiki had threads included. A comment whose author has no account is written by
the admin with "Author in Confluence: name" at the top. A comment the wiki refuses (comments switched off, say) is
reported as `comment-skipped` and tried again next run; a comment changed or deleted in Confluence after its import is
left as it is, and one deleted in the wiki is not added again. Mapping kind `comment`.

Not imported, by decision: page history (Confluence keeps it, and each page links to its original), likes, drafts, blog posts, personal spaces, templates, profile pictures.

## Repeat runs

New table:

```sql
CREATE TABLE IF NOT EXISTS import_sources (
    source TEXT NOT NULL,            -- 'confluence:' + normalised base URL
    kind TEXT NOT NULL CHECK (kind IN ('space', 'page', 'attachment')),
    source_id TEXT NOT NULL,         -- Confluence id or space key
    target_id TEXT NOT NULL,         -- WikiRazom id
    source_version INTEGER,          -- Confluence version number at import
    target_version INTEGER,          -- WikiRazom page version written by the import
    source_url TEXT NOT NULL DEFAULT '',
    source_author TEXT NOT NULL DEFAULT '',
    source_created_at TIMESTAMPTZ,
    source_updated_at TIMESTAMPTZ,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (source, kind, source_id)
);
CREATE INDEX IF NOT EXISTS import_sources_target_idx ON import_sources(target_id);
```

| Confluence page | WikiRazom page | Action |
|---|---|---|
| Not imported yet | — | Create |
| Same version as last import | any | Skip |
| Newer version | Unchanged since the import (`version = target_version`) | Update |
| Newer version | Edited in WikiRazom since the import | **Proposal** with the new text (no overwrite); reported as a conflict |
| Moved in Confluence | Unchanged since the import | Move to the new parent |
| Moved in Confluence | Edited in WikiRazom since the import | Left where it is: the people who edit it decide where it lives |
| Deleted in Confluence (whole-space import only) | — | Left as is; reported as `removed-at-source` |

After a proposal no revision of the page is the import's any more: none takes the author and date of a later Confluence
version, and every later Confluence change is a proposal too.

Deleted WikiRazom pages that are in the table are not re-created unless `--recreate-deleted` is given; they are reported as
`deleted-here`. A re-created page gets its Confluence comments again: those imported before stay on the deleted page. A page moved in WikiRazom without an edit is moved back on the next run that finds it under another parent
than the import put it: the table keeps no Confluence parent to tell a local move from a Confluence one.

Attachments are recorded with their Confluence version. A new file version does not change the page version in Confluence,
so every run lists the files of every imported page (one request per page): a new or changed file makes the page an update
(or a conflict). The old file is removed once the page is rewritten and no page links to it any more, those in the
trash included; a page in conflict keeps it. A file the wiki refused (type, size, antivirus) is remembered and tried again only when it or its page
changes; a network failure is tried again on the next run.

The record key is the Confluence address given with `--url`. A space that already holds pages imported from another
address is refused, so the same Confluence reached as `http://` and `https://`, or under a new domain, is never copied twice.

A failure stays local: an unreadable page or ancestor, a space key taken by an archived space, or a page that cannot be
written is reported as `failed` and the rest of the import goes on. A page that fails after its files and before its text
loses the files the run uploaded for it, and the next run writes it again even when Confluence kept its version, so its
text never stays on old files.

## Writes

Through `createServices(db)` as the `--as` actor, like `seed.ts`. Per page:

0. Pass 0 (`--permissions`): groups and space grants, then every selected page's restrictions are read and its access
   worked out (above). A page whose restrictions cannot be read is not created, nor is anything below it.
1. Pass 1, in tree order: create missing pages (title, parent) and record them, so every page id is known before any
   text is converted; move pages whose parent changed; set a page's grants right after it is created or kept, so its
   title is never open wider than in Confluence. A space home page created now is pinned while the space has room.
2. Pass 2: upload new or changed attachments.
3. Pass 3: convert the text with all page and attachment ids resolved and save it with the labels as tags (`updatePage`,
   message "Imported from Confluence"), or a proposal for a conflict (above). A label longer than a tag allows is reported.

A newly created page therefore has two revisions: the empty one from pass 1 and the imported text.

## Report

One JSON line per page:

```json
{"sourceId":"123","url":"https://…","title":"…","space":"DOCS","targetId":"…",
 "action":"created|updated|skipped|conflict|failed|deleted-here|removed-at-source","moved":true,
 "attachments":{"imported":3,"refused":[{"fileName":"setup.exe","reason":"…"}]},
 "warnings":[{"code":"table-flattened"},{"code":"macro-unsupported","detail":"roadmap"}],
 "grants":[{"principal":"everyone","level":"none"},{"principal":"ann@example.com","level":"edit"}],"error":"…"}
```

plus a summary at the end: counts per action, warnings by kind, refused attachments by reason, unknown users.

## Code layout

| File | Role |
|---|---|
| `server/src/import/confluence/client.ts` | REST client: auth, paging, retries, downloads |
| `server/src/import/confluence/storage.ts` | Storage format → Markdown, pure (no I/O) |
| `server/src/import/confluence/xml.ts` | Storage parser: a small element tree |
| `server/src/import/confluence/macros.ts` | Macro converter registry |
| `server/src/import/confluence/labels.ts` | Text written into pages (notes, revision message), uk/en |
| `server/src/import/confluence/permissions.ts` | Permission and restriction mapping, pure |
| `server/src/import/confluence/principals.ts` | Confluence people and groups as WikiRazom users and groups |
| `server/src/import/confluence/directory.ts` | The database export (`--directory`): people, members, permissions, favourites |
| `server/src/import/confluence/archive.ts` | Pages exported from the database (`--page-export`), served over the client where the REST API cannot |
| `server/src/import/confluence/signatures.ts` | Digital Signature records from the directory export, and their signing times |
| `server/src/import/attribution.ts` | Original authors and dates on imported pages, revisions and comments |
| `server/src/import/sources.ts` | The mapping table (`import_sources`), shared by every importer |
| `server/src/import/confluence/run.ts` | Selection, the passes, the report |
| `server/scripts/import-confluence.ts` | CLI |

Later, an admin page can start the same `run.ts` as a background job.

## Tests

All fixtures are invented. `storage.test.ts`: every element and macro in the tables above, plus unknown macros and broken
markup. `permissions.test.ts`: the mapping table. `import-confluence.test.ts`: a fake Confluence REST server (local HTTP,
like the webhook and digest tests) against PGlite and PostgreSQL: first import, repeat run, update, conflict to proposal,
move, refused attachment, restrictions, dry run.

## Open questions

1. One revision instead of two for a new page (pass 1 + pass 3) would need an import-only service method that creates the
   page with its attachments and text in one transaction. Worth it?
2. Decided: comments are imported by their authors (Comments, above); page history is not (each page links to its original).
