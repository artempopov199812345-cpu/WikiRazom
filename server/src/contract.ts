/**
 * Service-layer contract. src/services.ts implements `Services`; REST (src/http.ts) and
 * MCP (src/mcp.ts) are thin adapters over it. Every method:
 *   - takes the acting `Actor` (human session or agent token),
 *   - checks permissions via src/permissions.ts and throws AppError (403/404/409/400) from src/types.ts,
 *   - writes an audit_log row for every mutation (actor_type, actor_id, token_id, action, resource, detail),
 *   - never returns pages/spaces the actor cannot read (level < "read" = treat as not found).
 * Dates are ISO strings in DTOs.
 */
import type { NoticeKind } from "./content/notice-text.js";
import type { Actor, Level } from "./types.js";

/** MCP tools and the minimum level each needs on its target. Token `tools` allowlists pick from these names. */
export const MCP_TOOLS: { name: string; level: Level; description: string }[] = [
    { name: "whoami", level: "read", description: "Хто я і який у мене доступ" },
    { name: "list_spaces", level: "read", description: "Список доступних просторів" },
    { name: "get_page_tree", level: "read", description: "Дерево сторінок простору" },
    { name: "search", level: "read", description: "Повнотекстовий пошук" },
    { name: "read_page", level: "read", description: "Прочитати сторінку (Markdown)" },
    { name: "list_templates", level: "read", description: "Шаблони сторінок простору і всієї вікі" },
    { name: "read_template", level: "read", description: "Прочитати шаблон сторінки (Markdown)" },
    { name: "get_page_history", level: "read", description: "Історія версій сторінки" },
    { name: "list_stale_pages", level: "read", description: "Сторінки з простроченим переглядом" },
    { name: "list_comments", level: "read", description: "Коментарі сторінки" },
    { name: "list_proposals", level: "read", description: "Пропозиції змін" },
    { name: "list_attachments", level: "read", description: "Вкладення сторінки (назви, типи, розміри, адреси)" },
    { name: "get_acknowledgements", level: "read", description: "Ознайомлення зі сторінкою: хто має і хто вже ознайомився" },
    { name: "add_comment", level: "comment", description: "Додати коментар" },
    { name: "propose_edit", level: "propose", description: "Запропонувати нову версію сторінки" },
    { name: "propose_new_page", level: "propose", description: "Запропонувати нову сторінку" },
    { name: "update_page", level: "edit", description: "Змінити сторінку напряму" },
    { name: "create_page", level: "edit", description: "Створити сторінку напряму" },
    { name: "get_links", level: "read", description: "Зв’язки статті в обох напрямках" },
    { name: "read_revision", level: "read", description: "Прочитати збережену версію" },
    { name: "list_studio_diagrams", level: "read", description: "Схеми Studio в просторі" },
    { name: "request_space_access", level: "read", description: "Надіслати адміністратору запит на доступ" },
    { name: "my_access_requests", level: "read", description: "Мої запити на доступ" },
    { name: "create_space", level: "edit", description: "Створити свій простір лише за явним дозволом" },
    { name: "create_studio_diagram", level: "edit", description: "Створити схему Studio" },
    { name: "merge_page", level: "edit", description: "Об’єднати незалежні правки статті" },
    { name: "restore_page", level: "edit", description: "Повернути текст і назву попередньої версії" },
    { name: "upload_image", level: "edit", description: "Додати зображення до сторінки" },
    { name: "content_guide", level: "read", description: "Посібник з авторства Markdown і блоків" },
    { name: "get_outline", level: "read", description: "Заголовки сторінки з id розділів і рядками" },
    { name: "read_section", level: "read", description: "Прочитати один розділ" },
    { name: "validate_content", level: "read", description: "Перевірити Markdown без збереження" },
    // Section and block edits: a write at edit level, a proposal at propose level (see server/src/mcp.ts).
    { name: "replace_section", level: "propose", description: "Замінити вміст розділу" },
    { name: "insert_section", level: "propose", description: "Додати розділ перед або після іншого" },
    { name: "delete_section", level: "propose", description: "Видалити розділ з підрозділами" },
    { name: "append_to_page", level: "propose", description: "Додати текст у кінець сторінки" },
    { name: "find_replace", level: "propose", description: "Замінити фрагмент тексту" },
    { name: "insert_chart", level: "propose", description: "Вставити графік" },
    { name: "insert_kpi", level: "propose", description: "Вставити ключові показники" },
    { name: "insert_diagram", level: "propose", description: "Вставити діаграму Mermaid" },
    { name: "insert_formula", level: "propose", description: "Вставити формулу" },
    { name: "insert_callout", level: "propose", description: "Вставити виноску" },
    { name: "insert_collapsible", level: "propose", description: "Вставити згортку" },
    { name: "insert_table", level: "propose", description: "Вставити таблицю" },
    { name: "insert_checklist", level: "propose", description: "Вставити чек-лист" },
];

export interface ActorRef {
    type: "user" | "agent";
    id: string | null;
    name: string;
}

// icon, cover and the other optional fields below are optional for clients that talk to an older server: they must
// tolerate their absence. The server always sends them.
export interface SpaceDto {
    id: string;
    key: string;
    name: string;
    description: string;
    icon: string;
    cover?: string; // preset key from COVER_PRESETS, or '' for none
    level: Level; // actor's level on the space root
    pageCount: number; // pages visible to the actor
    // Only on getSpace and updateSpace (not in the list): pinned pages the actor can read, in pin order.
    pinnedPageIds?: string[];
    // Only on getSpace and updateSpace: up to 5 users and agents with the admin grant on the space, by name.
    owners?: PrincipalRefDto[];
}

/** A person or an agent as the showcase shows it: a name and an id, never an email or a service field. */
export interface PrincipalRefDto {
    type: "user" | "agent";
    id: string;
    name: string;
}

/** One card of the space showcase ("Почніть тут"): a pinned page the actor can read. */
export interface StartHereItemDto {
    id: string;
    title: string;
    icon?: string; // one emoji, or '' for none
    excerpt: string; // plain text, at most 140 characters
    updatedAt: string;
    updatedBy: PrincipalRefDto | null;
}

/** When a page of a space last changed, for the structure view. No title and no body. */
export interface PageMetaDto {
    id: string;
    updatedAt: string;
    updatedBy: PrincipalRefDto | null;
}

export interface TreeNode {
    id: string;
    parentId: string | null;
    title: string;
    icon?: string; // one emoji, or '' for none
    status: "draft" | "published";
    position: number;
    level: Level;
    stale: boolean;
    verifiedAt: string | null;
    reviewIntervalDays: number | null;
}

/** A page template, without its text. */
export interface TemplateDto {
    id: string;
    spaceId: string | null; // null for a template of the whole wiki
    name: string;
    description: string;
    updatedAt: string;
    updatedBy: ActorRef;
    canManage: boolean; // the actor may change and delete it
}

/** One deletion in a space's trash: the page someone deleted and the subpages that went with it. */
export interface TrashItemDto {
    id: string;
    title: string;
    icon: string; // one emoji, or '' for none
    pages: number; // pages this deletion removed, the page itself included
    deletedAt: string;
    deletedBy: ActorRef | null; // null when the audit log no longer holds the deletion
    parentDeleted: boolean; // the parent page is in the trash too and has to come back first
    purgeAt: string | null; // when data.trashRetentionDays removes it for good; null while that is off
}

export interface PageDto {
    id: string;
    spaceId: string;
    spaceKey: string;
    parentId: string | null;
    title: string;
    icon?: string; // one emoji, or '' for none
    cover?: string; // preset key from COVER_PRESETS, or '' for none
    contentMd: string;
    version: number;
    status: "draft" | "published";
    tags: string[];
    owner: ActorRef | null;
    reviewIntervalDays: number | null;
    verifiedAt: string | null;
    verifiedBy: string | null;
    reviewDueAt: string | null; // (verifiedAt ?? updatedAt) + interval, null if no interval
    stale: boolean; // reviewDueAt < now
    createdBy: ActorRef;
    updatedBy: ActorRef;
    createdAt: string;
    updatedAt: string;
    level: Level; // actor's level on this page
    breadcrumbs: { id: string; title: string }[]; // ancestors root-first, only ones the actor can read
    openProposals: number;
}

/** A page as a list shows it: no body, no breadcrumbs, no proposal count. */
export type PageSummaryDto = Pick<
    PageDto,
    "id" | "spaceId" | "spaceKey" | "parentId" | "title" | "status" | "version" | "owner" | "reviewIntervalDays" | "verifiedAt" | "verifiedBy" | "reviewDueAt" | "stale" | "level" | "updatedAt"
>;

export interface RevisionDto {
    id: string;
    version: number;
    title: string;
    message: string;
    author: ActorRef;
    createdAt: string;
    contentMd?: string; // only in getRevision
}

export interface DiffLine {
    op: "add" | "del" | "same";
    text: string;
}

export interface ProposalDto {
    id: string;
    kind: "edit" | "create";
    spaceId: string;
    pageId: string | null;
    parentId: string | null;
    baseVersion: number | null;
    currentVersion: number | null; // page.version now (edit proposals); != baseVersion means outdated
    title: string;
    contentMd: string;
    rationale: string;
    status: "open" | "accepted" | "rejected" | "withdrawn";
    author: ActorRef;
    reviewedBy: string | null;
    reviewNote: string;
    reviewedAt: string | null;
    resultPageId: string | null;
    createdAt: string;
    diff?: DiffLine[] | null; // in getProposal: the proposal's own change (base version -> proposed; empty base for create); null when too large to compare
    mergeable?: boolean | null; // in getProposal, open edit proposals: true = applies cleanly on top of the current page
    mergeState?: "clean" | "conflict" | "unknown" | null; // in getProposal, open edit proposals: "unknown" = the check did not finish, so no verdict
}

/** A proposal in a list: no body, no reviewer note, no diff. Use getProposal for those. */
export type ProposalSummaryDto = Omit<ProposalDto, "contentMd" | "reviewNote" | "diff" | "mergeable"> & {
    targetTitle: string | null; // title of the page the proposal changes (create: its parent page, null at space level)
    addedLines: number | null; // lines added by the change; null when not counted (too large, or not counted yet)
    removedLines: number | null;
};

export interface AttachmentDto {
    id: string;
    pageId: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    uploadedBy: ActorRef;
    createdAt: string;
    url: string; // `/api/attachments/${id}`, same origin, cookie or Bearer auth
}

export interface AttachmentFileDto extends AttachmentDto {
    data: Uint8Array; // file bytes; only getAttachment returns them (never over MCP)
}

/** Where the bytes of a file are on the server's disk, or the bytes themselves. */
export type FileContent = { path: string } | { data: Uint8Array };

/** An attachment to be sent. A path is the server's own: it never leaves it. */
export type OpenAttachmentDto = AttachmentDto & { content: FileContent };

/**
 * The text a comment is about. `blockId` is null when an agent quotes text without naming a block; `quote` is 1-300
 * characters after cleaning (see cleanAnchorQuote in services.ts).
 */
export interface CommentAnchor {
    blockId: string | null;
    quote: string;
}

/** What is mailed to a person: nothing, what is addressed to them, or every notification. */
export const MAIL_MODES = ["off", "personal", "all"] as const;
export type MailMode = (typeof MAIL_MODES)[number];

/** Why the last letter to a person was not sent. */
export interface MailFailure {
    at: string;
    reason: string;
    code: string | null;
}

/** What an administrator is told about mail to people: the settings still to be filled in, and the last failure. */
export interface MailStatus {
    missing: string[];
    failure: MailFailure | null;
}

/** A page or a whole space a person follows. */
export interface WatchTarget {
    type: "page" | "space";
    id: string;
}

export interface NotificationDto {
    id: string;
    kind: NoticeKind;
    at: string;
    read: boolean;
    /** Events gathered in this one while it was unread. */
    changes: number;
    actor: { type: "user" | "agent"; id: string; name: string } | null;
    /** The page, or the proposal for a closed one. */
    title: string;
    icon: string;
    /** Null when the person cannot open the page: only a proposal of their own is still shown then. */
    pageId: string | null;
    spaceName: string | null;
    commentId: string | null;
    proposalId: string | null;
    /** The start of the comment, as plain text. */
    excerpt: string;
}

export interface CommentDto {
    id: string;
    pageId: string;
    body: string;
    author: ActorRef;
    resolved: boolean;
    createdAt: string;
    /** Null for a comment without an inline anchor. */
    anchor: CommentAnchor | null;
    /** The comment that starts the thread this one replies in; null for a comment that starts one. */
    parentId: string | null;
    /** When the author last changed the text; null while it is the original. */
    editedAt: string | null;
}

export interface SearchHit {
    pageId: string;
    spaceId: string;
    spaceKey: string;
    title: string;
    icon?: string; // one emoji, or '' for none
    snippet: string; // plain text around the match, max ~240 chars
    score: number;
    /** [start, end) ranges into `snippet` that match the query, sorted, non-overlapping. */
    highlights: [number, number][];
    /** Where the query matched: the title, the body, or both. */
    matchedIn: "title" | "body" | "both";
    /** ISO time of the last update of the page. */
    updatedAt: string;
}

export interface SearchOptions {
    spaceId?: string;
    limit?: number;
    /** "all" (default): every word must match. "any": a page matching some words ranks by how many. */
    mode?: "all" | "any";
}

/** Search with the metadata the UI and MCP need: hits, a corrected query, the total readable matches, and the time. */
export interface SearchResult {
    hits: SearchHit[];
    /** The corrected query when a typo was corrected and the corrected query has readable hits; else null. */
    suggestion: string | null;
    /** Readable matches of the whole query, not capped by the limit. */
    total: number;
    tookMs: number;
}

export interface GrantDto {
    id: string;
    resourceType: "space" | "page";
    resourceId: string;
    principalType: "user" | "agent" | "group";
    principalId: string;
    principalName: string;
    level: Level;
}

/** A grant with where it applies: the space it is in and the title of the space or page it is on. */
export interface PrincipalGrantDto extends GrantDto {
    spaceId: string | null;
    spaceKey: string | null;
    resourceTitle: string | null;
}

export interface UserDto { id: string; email: string; name: string; isAdmin: boolean; disabled: boolean; createdAt: string }
export interface GroupDto { id: string; name: string; description: string; isEveryone: boolean; members: { type: "user" | "agent"; id: string; name: string }[] }
export interface AgentDto { id: string; name: string; description: string; disabled: boolean; createdAt: string }
export interface TokenDto {
    id: string;
    agentId: string;
    name: string;
    prefix: string;
    spaceIds: string[] | null;
    pageIds: string[] | null;
    maxLevel: Level;
    tools: string[] | null;
    expiresAt: string | null;
    revokedAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
}
/** Secret is never part of this DTO: it is returned once, by create and by rotateSecret. */
export interface WebhookDto {
    id: string;
    url: string;
    events: string[];
    spaceIds: string[] | null; // null = all spaces
    active: boolean;
    createdAt: string;
    lastStatus: number | null;
    lastError: string | null;
    lastAt: string | null;
}
export interface WebhookTestResult {
    ok: boolean;
    status: number | null;
    error: string | null;
}
export interface AuditDto {
    id: number;
    ts: string;
    actorType: string;
    actorId: string | null;
    actorName: string;
    tokenId: string | null;
    action: string;
    resourceType: string | null;
    resourceId: string | null;
    detail: Record<string, unknown>;
}

export interface Services {
    // ---- spaces (create/update/archive: workspace admin only; read: any page/space level >= read)
    listSpaces(a: Actor): Promise<SpaceDto[]>;
    getSpace(a: Actor, idOrKey: string): Promise<SpaceDto>;
    createSpace(a: Actor, i: { key: string; name: string; description?: string; icon?: string }): Promise<SpaceDto>;
    // pinnedPageIds: at most 6 distinct pages of this space, in pin order (workspace admin only, like the other fields)
    updateSpace(
        a: Actor,
        id: string,
        i: { name?: string; description?: string; icon?: string; cover?: string; pinnedPageIds?: string[]; expectedPinnedPageIds?: string[] },
    ): Promise<SpaceDto>;
    getTree(a: Actor, spaceId: string): Promise<TreeNode[]>; // flat list, readable pages only, ordered by position, title
    // Pinned pages the actor can read, in pin order (at most 6). Drafts only for their owner, as in discovery.
    getStartHere(a: Actor, spaceId: string): Promise<StartHereItemDto[]>;
    // id, updatedAt and updatedBy of every readable page of the space (at most 2000). No titles, no bodies.
    getPagesMeta(a: Actor, spaceId: string): Promise<PageMetaDto[]>;

    // ---- pages
    getPage(a: Actor, id: string): Promise<PageDto>; // needs read
    // The ids among these the actor may read now. Missing, deleted, archived and hidden ids are left out, the same way getPage refuses them. One set-based check: no page bodies are read.
    visiblePageIds(a: Actor, ids: string[]): Promise<Set<string>>;
    // With templateId (a template of the space or of the whole wiki) the text is the template's unless contentMd is given; the
    // files of the template the text shows become files of the page.
    // create needs "edit" on parent page, or on the space when parentId is null
    createPage(a: Actor, i: { spaceId: string; parentId?: string | null; title: string; contentMd?: string; templateId?: string; status?: "draft" | "published"; tags?: string[]; reviewIntervalDays?: number | null; icon?: string; cover?: string; message?: string }): Promise<PageDto>;
    // needs "edit"; baseVersion must equal current version else 409 conflict. Creates a revision. Icon and cover alone need no
    // baseVersion and write no revision (they are changed in place, like a tag change without a new version).
    updatePage(a: Actor, id: string, i: { baseVersion?: number; title?: string; contentMd?: string; status?: "draft" | "published"; tags?: string[]; reviewIntervalDays?: number | null; ownerId?: string | null; icon?: string; cover?: string; message?: string }): Promise<PageDto>;
    // needs "read" on the page and "edit" on the new parent, or on the space when parentId is null. Copies the text, tags, icon,
    // cover and files, with withSubpages also of the subpages the actor sees; links between copied pages lead to the copies.
    // History, comments and permissions stay behind, except denials: the copy stays closed to those the page was closed to.
    copyPage(a: Actor, id: string, i: { spaceId: string; parentId?: string | null; title?: string; withSubpages?: boolean }): Promise<PageDto>;
    // needs "edit" on page and on the new parent/space; no cycles
    movePage(a: Actor, id: string, i: { parentId: string | null; position?: number }): Promise<PageDto>;
    deletePage(a: Actor, id: string): Promise<void>; // needs "admin" on page; soft delete incl. subtree
    // deletions the actor could undo, latest first: "admin" on every page of each, the same rule as deletePage
    listTrash(a: Actor, spaceId: string): Promise<TrashItemDto[]>;
    // brings back a page of listTrash with everything its deletion removed, to its old place; 409 while its parent is in the trash
    undeletePage(a: Actor, id: string): Promise<PageDto>;
    verifyPage(a: Actor, id: string, i: { baseVersion: number }): Promise<PageDto>; // needs "edit"; baseVersion must equal the current version (else 409); sets verified_at=now, verified_by
    // readable stale pages, most overdue first; summaries (no bodies). limit default 50 (max 201 internally, see routes); cursor from the last item
    listStale(a: Actor, i?: { spaceId?: string; limit?: number; cursor?: string }): Promise<PageSummaryDto[]>;
    countStale(a: Actor, i?: { spaceId?: string }): Promise<number>;
    exportSpace(a: Actor, spaceId: string): Promise<{ path: string; contentMd: string }[]>; // readable pages as markdown files, path from title tree

    // ---- page templates: for everyone with read on the space, changed by its admins; those of the whole wiki (spaceId null)
    // are for everyone but tokens limited to certain pages, changed by workspace admins. The text and its files are taken from a page the actor can read.
    listTemplates(a: Actor, spaceId: string): Promise<TemplateDto[]>; // of the space first, then of the whole wiki
    getTemplate(a: Actor, id: string): Promise<TemplateDto & { contentMd: string }>;
    createTemplate(a: Actor, i: { spaceId?: string | null; pageId: string; name: string; description?: string }): Promise<TemplateDto>;
    updateTemplate(a: Actor, id: string, i: { pageId?: string; name?: string; description?: string }): Promise<TemplateDto>;
    deleteTemplate(a: Actor, id: string): Promise<void>;

    // ---- revisions
    listRevisions(a: Actor, pageId: string, i?: { limit?: number }): Promise<RevisionDto[]>; // newest first; limit keeps the newest N
    getRevision(a: Actor, pageId: string, version: number): Promise<RevisionDto>;
    diff(a: Actor, pageId: string, from: number, to: number): Promise<DiffLine[]>; // line diff of content
    restoreRevision(a: Actor, pageId: string, version: number): Promise<PageDto>; // needs "edit"; new revision with old content

    // ---- proposals
    // edit proposal: needs "propose" on page. create proposal: needs "propose" on parent (or space when parentId null)
    createProposal(a: Actor, i: { kind: "edit"; pageId: string; baseVersion: number; title?: string; contentMd: string; rationale?: string } | { kind: "create"; spaceId: string; parentId?: string | null; title: string; contentMd: string; rationale?: string }): Promise<ProposalDto>;
    // readable only, newest first; summaries (no bodies or diffs). limit default 50; cursor is the last item's sort key
    listProposals(a: Actor, i?: { status?: string; spaceId?: string; pageId?: string; mine?: boolean; limit?: number; cursor?: string }): Promise<ProposalSummaryDto[]>;
    countProposals(a: Actor, i?: { status?: string; spaceId?: string; pageId?: string; mine?: boolean }): Promise<number>;
    getProposal(a: Actor, id: string): Promise<ProposalDto>; // includes diff
    // accept: needs "edit" on page (edit kind) or on parent/space (create kind). Edit kind with stale baseVersion -> 409 unless force.
    acceptProposal(a: Actor, id: string, i?: { note?: string; force?: boolean }): Promise<ProposalDto>;
    rejectProposal(a: Actor, id: string, i?: { note?: string }): Promise<ProposalDto>; // needs "edit"
    withdrawProposal(a: Actor, id: string): Promise<ProposalDto>; // author only

    // ---- comments
    listComments(a: Actor, pageId: string, i?: { limit?: number; cursor?: string }): Promise<CommentDto[]>; // needs read; oldest first, 100 per page by default
    countComments(a: Actor, pageId: string): Promise<number>; // needs read
    addComment(a: Actor, pageId: string, body: string, anchor?: CommentAnchor | null, parentId?: string | null): Promise<CommentDto>; // needs "comment"; a reply (parentId) has no anchor, one to a reply joins its thread, and one to a resolved thread opens it
    updateComment(a: Actor, commentId: string, body: string): Promise<CommentDto>; // its author, with "comment"
    deleteComment(a: Actor, commentId: string): Promise<void>; // its author while nobody else has replied, or "admin"; the replies go with it
    resolveComment(a: Actor, commentId: string, resolved: boolean): Promise<CommentDto>; // of a whole thread, by its first comment: author or "edit"

    // ---- attachments: files stored in the database; access follows the page.
    // upload and delete need "edit" on the page, list and download need "read". Unreadable page -> 404.
    uploadAttachment(a: Actor, pageId: string, i: { fileName: string; mimeType: string; data: Uint8Array }): Promise<AttachmentDto>;
    listAttachments(a: Actor, pageId: string): Promise<AttachmentDto[]>;
    getAttachment(a: Actor, id: string): Promise<AttachmentFileDto>; // whole in memory
    openAttachment(a: Actor, id: string): Promise<OpenAttachmentDto>; // the same access, for a download
    deleteAttachment(a: Actor, id: string): Promise<void>; // soft delete

    // ---- search (full text + trigram on title), readable pages only
    search(a: Actor, q: string, i?: SearchOptions): Promise<SearchHit[]>;
    // same search with the total, the suggestion and the time (search syntax and filters: server/src/search/query.ts)
    searchDetailed(a: Actor, q: string, i?: SearchOptions): Promise<SearchResult>;

    // ---- permissions (needs "admin" on the resource)
    listGrants(a: Actor, resourceType: "space" | "page", resourceId: string): Promise<GrantDto[]>;
    // every grant of one principal, with the space and the resource title (workspace admins; one query)
    listPrincipalGrants(a: Actor, principalType: "user" | "agent" | "group", principalId: string): Promise<PrincipalGrantDto[]>;
    setGrant(a: Actor, i: { resourceType: "space" | "page"; resourceId: string; principalType: "user" | "agent" | "group"; principalId: string; level: Level }): Promise<GrantDto>; // upsert
    removeGrant(a: Actor, grantId: string): Promise<void>;
    // explain the effective level of a principal on a page/space (for the UI "why can X see this")
    effectiveLevel(a: Actor, i: { principalType: "user" | "agent"; principalId: string; resourceType: "space" | "page"; resourceId: string }): Promise<{ level: Level }>;

    // ---- admin (workspace admin only, humans only)
    listUsers(a: Actor): Promise<UserDto[]>;
    /** With `passwordHash` (an import only, never from the API): the hash another system made, kept until the next sign-in. */
    createUser(a: Actor, i: { email: string; name: string; isAdmin?: boolean; disabled?: boolean } & ({ password: string } | { passwordHash: string })): Promise<UserDto>;
    updateUser(a: Actor, id: string, i: { name?: string; isAdmin?: boolean; disabled?: boolean; password?: string }): Promise<UserDto>;
    /**
     * People only: the actor's own password. `verifiedHash` is the stored hash the caller checked the current password
     * against; a password changed since then is a 409. Ends the person's sessions except `keepSession` (a session token).
     */
    changePassword(a: Actor, i: { password: string; verifiedHash: string; keepSession?: string }): Promise<void>;
    listGroups(a: Actor): Promise<GroupDto[]>;
    createGroup(a: Actor, i: { name: string; description?: string }): Promise<GroupDto>;
    // not allowed for "everyone". expected: the membership the caller saw; when given and the group has changed since, 409 (no overwrite)
    setGroupMembers(a: Actor, groupId: string, members: { type: "user" | "agent"; id: string }[], expected?: { type: "user" | "agent"; id: string }[]): Promise<GroupDto>;
    listAgents(a: Actor): Promise<AgentDto[]>;
    createAgent(a: Actor, i: { name: string; description?: string }): Promise<AgentDto>;
    updateAgent(a: Actor, id: string, i: { name?: string; description?: string; disabled?: boolean }): Promise<AgentDto>;
    listTokens(a: Actor, agentId: string): Promise<TokenDto[]>;
    // maxLevel in read|comment|propose|edit. Returns plaintext token once.
    createToken(a: Actor, agentId: string, i: { name: string; spaceIds?: string[] | null; pageIds?: string[] | null; maxLevel: Level; tools?: string[] | null; expiresAt?: string | null }): Promise<{ token: string; info: TokenDto }>;
    revokeToken(a: Actor, tokenId: string): Promise<void>;
    listAudit(a: Actor, i?: { limit?: number; before?: number; actorType?: string; actorId?: string; resourceId?: string }): Promise<AuditDto[]>;

    // ---- outgoing webhooks (workspace admin only). See server/src/webhooks.ts for events and signing.
    listWebhooks(a: Actor): Promise<WebhookDto[]>;
    createWebhook(a: Actor, i: { url: string; events: string[]; spaceIds?: string[] | null; active?: boolean }): Promise<WebhookDto & { secret: string }>;
    updateWebhook(a: Actor, id: string, i: { url?: string; events?: string[]; spaceIds?: string[] | null; active?: boolean; rotateSecret?: boolean }): Promise<WebhookDto & { secret?: string }>;
    deleteWebhook(a: Actor, id: string): Promise<void>;
    testWebhook(a: Actor, id: string): Promise<WebhookTestResult>; // one signed test delivery, no retries

    // ---- principals directory for pickers (any logged-in human): users, agents, groups (id+name)
    directory(a: Actor): Promise<{ users: { id: string; name: string }[]; agents: { id: string; name: string }[]; groups: { id: string; name: string }[] }>;
}
