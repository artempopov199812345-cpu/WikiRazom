# WikiRazom REST API (contract)

All endpoints are under `/api`, JSON in and out. DTO shapes are defined in `server/src/contract.ts`.

**Auth.** Humans: HttpOnly cookie `wrz_session` set by login. Agents: `Authorization: Bearer wrz_...` (same API, scoped by the token).
**Errors.** Non-2xx responses have body `{ "error": { "code": string, "message": string } }`
(codes: `unauthorized` 401, `forbidden` 403, `not_found` 404, `conflict` 409, `bad_request` 400).
Lists return plain JSON arrays. `204` responses have no body.

| Method | Path | Body / query | Returns | Service |
| --- | --- | --- | --- | --- |
| GET | /api/health | | `{ok:true}` | — |
| POST | /api/auth/login | `{email,password}` | `{id,name,email,isAdmin}` + cookie | — |
| POST | /api/auth/password | `{currentPassword,newPassword}` | 204; 403 for a wrong current password (counts towards the login lock: of the email at the client's address, and of the account at ten times the limit), for agents and where Keycloak sign-in is required. Ends the person's other sessions | changePassword |
| POST | /api/auth/logout | | 204 | — |
| POST | /api/auth/logout-all | | 204 | Усі браузерні сесії поточного користувача вікі |
| GET | /api/auth/me | | `{id,name,email,isAdmin,tourSeen}` (agents: no `tourSeen`) or 401 | — |
| POST | /api/auth/tour | `{seen:true}` | 204; 400 for another body; 403 for agents | — |
| GET | /api/directory | | `{users,agents,groups}` | directory |
| GET | /api/spaces | | `SpaceDto[]` | listSpaces |
| POST | /api/spaces | `{key,name,description?,icon?}` | `SpaceDto` | createSpace |
| GET | /api/spaces/:idOrKey | | `SpaceDto` | getSpace |
| PATCH | /api/spaces/:id | `{name?,description?,icon?}` | `SpaceDto` | updateSpace |
| GET | /api/spaces/:id/tree | | `TreeNode[]` | getTree |
| GET | /api/spaces/:id/export | | `{path,contentMd}[]` | exportSpace |
| GET | /api/pages/:id | | `PageDto` | getPage |
| GET | /api/pages/:id/preview | | `{id,title,spaceId,spaceKey,spaceName,spaceIcon,excerpt,owner,updatedAt}`, excerpt up to 180 characters of plain text | route only (routes/page-preview.ts), same read check as getPage |
| POST | /api/pages | `{spaceId,parentId?,title,contentMd?,templateId?,status?,tags?,reviewIntervalDays?,message?}` (without `contentMd` the text is the template's) | `PageDto` | createPage |
| PATCH | /api/pages/:id | `{baseVersion,title?,contentMd?,status?,tags?,reviewIntervalDays?,ownerId?,message?}` | `PageDto` (409 on stale baseVersion) | updatePage |
| POST | /api/pages/:id/copy | `{spaceId,parentId?,title?,withSubpages?}` | `PageDto` of the copy (201), with the files; subpages the caller cannot see are left out, at most 500 pages. Whoever is denied a page (a `none` grant, inherited ones included) is denied its copy; everyone else has the access of the new place | copyPage |
| POST | /api/pages/:id/move | `{parentId,position?}` | `PageDto` | movePage |
| DELETE | /api/pages/:id | | 204 (with its subpages, to the trash of the space) | deletePage |
| GET | /api/spaces/:id/trash | | `TrashItemDto[]`, deletions the caller could undo (admin on every page), latest first | listTrash |
| POST | /api/pages/:id/undelete | | `PageDto`: the page and what was deleted with it, back in place (409 while its parent is in the trash) | undeletePage |
| POST | /api/pages/:id/verify | `{baseVersion}` (the version the reviewer read) | `PageDto` (409 when the page has moved on) | verifyPage |
| GET | /api/spaces/:id/templates | | `TemplateDto[]` of the space, then of the whole wiki | listTemplates |
| GET | /api/templates/:id | | `TemplateDto` with `contentMd` | getTemplate |
| POST | /api/templates | `{spaceId?,pageId,name,description?}`: the text of the page is taken, with those of its own files that the text shows; without `spaceId` for the whole wiki (workspace admin) | `TemplateDto` (201) | createTemplate |
| PATCH | /api/templates/:id | `{pageId?,name?,description?}`; `pageId` replaces the text | `TemplateDto` | updateTemplate |
| DELETE | /api/templates/:id | | 204; pages made from it stay | deleteTemplate |
| GET | /api/pages/:id/revisions | | `RevisionDto[]` (no bodies) | listRevisions |
| GET | /api/pages/:id/revisions/:version | | `RevisionDto` (with contentMd) | getRevision |
| GET | /api/pages/:id/diff | `?from=&to=` | `DiffLine[]` | diff |
| POST | /api/pages/:id/revisions/:version/restore | | `PageDto` | restoreRevision |
| GET | /api/pages/:id/comments | | `CommentDto[]` | listComments |
| POST | /api/pages/:id/comments | `{body,anchor?,parentId?}`; `parentId` makes it a reply | `CommentDto` | addComment |
| PATCH | /api/comments/:id | `{resolved}` (a whole thread) or `{body}` (its author) | `CommentDto` | resolveComment / updateComment |
| DELETE | /api/comments/:id | | 204; the replies go with it, 409 for an author others have answered | deleteComment |
| GET | /api/pages/:id/attachments | | `AttachmentDto[]` | listAttachments |
| POST | /api/pages/:id/attachments | multipart/form-data, поле `file` | `AttachmentDto` (201) | uploadAttachment |
| GET | /api/attachments/:id | | байти файлу (`Content-Type`, `Content-Disposition`, `Content-Length`) | getAttachment |
| DELETE | /api/attachments/:id | | 204 (м'яке видалення) | deleteAttachment |
| GET | /api/stale | `?spaceId=&limit=` | `PageDto[]` | listStale |
| GET | /api/proposals | `?status=&spaceId=&pageId=&mine=1` | `ProposalDto[]` | listProposals |
| POST | /api/proposals | edit: `{kind:"edit",pageId,baseVersion,title?,contentMd,rationale?}`; create: `{kind:"create",spaceId,parentId?,title,contentMd,rationale?}` | `ProposalDto` | createProposal |
| GET | /api/proposals/:id | | `ProposalDto` (with diff) | getProposal |
| POST | /api/proposals/:id/accept | `{note?,force?}` | `ProposalDto` | acceptProposal |
| POST | /api/proposals/:id/reject | `{note?}` | `ProposalDto` | rejectProposal |
| POST | /api/proposals/:id/withdraw | | `ProposalDto` | withdrawProposal |
| GET | /api/search | `?q=&spaceId=&limit=` | `SearchHit[]` | search |
| GET | /api/grants | `?resourceType=&resourceId=` | `GrantDto[]` | listGrants |
| POST | /api/grants | `{resourceType,resourceId,principalType,principalId,level}` | `GrantDto` | setGrant |
| DELETE | /api/grants/:id | | 204 | removeGrant |
| GET | /api/grants/effective | `?principalType=&principalId=&resourceType=&resourceId=` | `{level}` | effectiveLevel |
| GET | /api/admin/users | | `UserDto[]` | listUsers |
| POST | /api/admin/users | `{email,name,password,isAdmin?}` | `UserDto` | createUser |
| PATCH | /api/admin/users/:id | `{name?,isAdmin?,disabled?,password?}` | `UserDto` | updateUser |
| GET | /api/admin/groups | | `GroupDto[]` | listGroups |
| POST | /api/admin/groups | `{name,description?}` | `GroupDto` | createGroup |
| PUT | /api/admin/groups/:id/members | `{members:[{type,id}],expectedMembers?:[{type,id}]}` | `GroupDto` (409 when the membership changed since `expectedMembers` was loaded) | setGroupMembers |
| GET | /api/admin/agents | | `AgentDto[]` | listAgents |
| POST | /api/admin/agents | `{name,description?}` | `AgentDto` | createAgent |
| PATCH | /api/admin/agents/:id | `{name?,description?,disabled?}` | `AgentDto` | updateAgent |
| GET | /api/admin/agents/:id/tokens | | `TokenDto[]` | listTokens |
| POST | /api/admin/agents/:id/tokens | `{name,spaceIds?,pageIds?,maxLevel,tools?,expiresAt?}` | `{token,info}` | createToken |
| DELETE | /api/admin/tokens/:id | | 204 | revokeToken |
| GET | /api/admin/audit | `?limit=&before=&actorType=&actorId=&resourceId=` | `AuditDto[]` | listAudit |
| GET | /api/admin/webhooks | | `WebhookDto[]` (без секрету) | listWebhooks |
| POST | /api/admin/webhooks | `{url,events,spaceIds?,active?}` | `WebhookDto` + `secret` (201; секрет лише тут) | createWebhook |
| PATCH | /api/admin/webhooks/:id | `{url?,events?,spaceIds?,active?,rotateSecret?}` | `WebhookDto` (+ `secret`, якщо `rotateSecret`) | updateWebhook |
| DELETE | /api/admin/webhooks/:id | | 204 | deleteWebhook |
| POST | /api/admin/webhooks/:id/test | | `{ok,status,error}`: одна підписана тестова доставка без повторів | testWebhook |
| GET | /api/admin/digest/preview | | `{title,week,text,channels,generatedAt}` | Digest.preview |
| POST | /api/admin/digest/send | | `{week,sentAt,trigger,results:[{channel,ok,error}]}` | Digest.send |

**Вебхуки.** Події: `page.create`, `page.update`, `page.delete`, `page.undelete`, `page.verify`, `proposal.create`, `proposal.accept`,
`proposal.reject`, `comment.add`, `page.acknowledge`, `attachment.upload`, `diagram.create`; підписка на точну назву або категорію (`page.*`).
Кожна доставка: POST з JSON `{event,id,at,actor{type,id,name},resource{type,id},spaceId,detail}` і заголовками
`X-WikiRazom-Event`, `X-WikiRazom-Delivery`, `X-WikiRazom-Timestamp` (Unix-секунди), `X-WikiRazom-Signature: sha256=HMAC-SHA256(секрет, "<timestamp>.<delivery>.<тіло>")`.
Повтори мають той самий `X-WikiRazom-Delivery`. Деталі, повтори і обмеження - у README, розділ «Вебхуки».

**Дайджест.** Щотижневий розклад і канали задаються в налаштуваннях вікі або змінними середовища (README, розділ «Щотижневий дайджест»).

**Вкладення.** Відомості про файли зберігаються в базі, вміст на диску ([file-storage.md](file-storage.md)): резервна копія складається з обох.
Завантажувати та видаляти може той, хто має рівень `edit` на сторінці (агент - лише з токеном рівня edit);
читати - `read`. Для сторінки без доступу відповідь 404. Дозволені типи: png, jpeg, gif, webp, pdf, txt, csv,
docx, xlsx, pptx, zip (SVG заборонено). Вміст має відповідати типу (перевіряються сигнатури файлу); картинка, вміст якої — інший дозволений тип картинки (JPEG з назвою .png), зберігається з тим типом. Розмір
обмежує `MAX_UPLOAD_MB` (типово 20). Зображення (png, jpeg, gif, webp) відкриваються `inline`; PDF і решта типів як завантаження, з
`Content-Security-Policy: default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox`. Файл віддається потоком; заголовок `Range` повертає його частину
(`206`). Коли на диску сервера закінчується місце, завантаження отримує `507 storage_full`.
Посилання в Markdown: `![назва](/api/attachments/<id>)`.

MCP endpoint: `POST /mcp` (Streamable HTTP, stateless), `Authorization: Bearer wrz_...`. See `server/src/mcp.ts`.
MCP tool `list_attachments {pageId}` (read) returns names, types, sizes and URLs; file bytes are never sent over MCP.

## Acknowledgement

The people who look after a page (its editors, its owner and admins) can ask readers to confirm they have read it. A
person confirms once: a later edit does not ask again, and the version read is kept. `content.acknowledgementsEnabled`
switches the feature off (the button is hidden, marks given stay).

- `GET /api/pages/:id/acknowledgement` → `{ enabled, statement, mine: { at, pageVersion, imported, statement } | null, report }`; `report` is `{ audience: [{ type: "user"|"group", id, name }], people: [{ userId, name, asked, marks: [...] }] }` for the people who look after the page while acknowledgement is on, else null. `people` lists everyone asked (a group asks its members now, the built-in `everyone` every active person) and anyone else who acknowledged (`asked: false`); marks newest first.
- `PUT /api/pages/:id/acknowledgement` with `{ statement?, audience: [{ type, id }] }` turns it on or changes it (up to 500 people and groups; humans who look after the page; audit `acknowledgement.require`).
- `DELETE /api/pages/:id/acknowledgement` turns it off and keeps the marks (audit `acknowledgement.stop`); 204.
- `POST /api/pages/:id/acknowledgement/remind` → `{ reminded }`; asks again those who have not acknowledged, except people asked within the last hour (humans who look after the page; audit `acknowledgement.remind`; 409 when the page does not ask).
- `POST /api/pages/:id/acknowledgement/confirm` with `{ version }` → the state; the reader's confirmation of the version they had open (400 for a missing or invalid version), humans only, read access; 409 when the page does not ask. A person with a mark already gets it back and nothing is added; the first confirmation is audited as `page.acknowledge`.

Marks carried over from another wiki (`imported`) keep their date and the text they were given under; a person may have several. The MCP tool `get_acknowledgements` gives agents the same state; agents never confirm.

## Notifications

What is told, and to whom: [notifications.md](notifications.md). Humans only: an agent token gets 403.

- `GET /api/notifications?limit=20&cursor=` → `{ items: [{ id, kind, at, read, changes, actor: { type, id, name } | null, title, icon, pageId, spaceName, commentId, proposalId, excerpt }], next }`, newest first, up to 50; `next` is the cursor of the next page or null. Only what the person can open now.
- `GET /api/notifications/count` → `{ unread }`, counted among the newest 100. An open tab asks every minute, so it does not count as activity for `security.sessionIdleHours`.
- `POST /api/notifications/read` with `{ ids }`, `{ commentId }` or `{ until }` (all up to this time: `at` of the newest one shown) → `{ unread }`.
- `GET /api/notifications/mail` → `{ mail: "off" | "personal" | "all", available }`; `available` is false while the wiki sends people no mail, which is the default. `PUT` with `{ mail }`; 204.
- `GET`, `PUT` and `DELETE /api/pages/:id/watch`, and the same for `/api/spaces/:id/watch` → `{ watching }`; read access.

## Discovery

Recent changes, recently viewed pages, favourites and tree neighbours, used by Home, Sidebar, Search palette and Page.

- `GET /api/discovery/recent-changes?limit=20&spaceId=` → `[{ pageId, title, spaceId, spaceKey, spaceName, spaceIcon, updatedAt, updatedBy: {id, name, type}, version, excerpt }]` (only pages the actor can read; latest first).
- `GET /api/discovery/recently-viewed?limit=10` → same item shape plus `viewedAt`; views are recorded server-side when a user opens a page (`POST /api/discovery/views/:pageId`, called by the page view; idempotent within 10 min; humans only; it also reads the person's notifications about the page itself).
- `GET /api/favorites` → items in the same shape plus `starredAt`; `PUT /api/favorites/:pageId` and `DELETE /api/favorites/:pageId` (humans only; read access required; hidden or deleted pages disappear from the list automatically).
- `GET /api/pages/:id/neighbours` → `{ previous: {pageId,title} | null, next: {...} | null }` in tree order (depth-first, siblings by position), only readable pages.
