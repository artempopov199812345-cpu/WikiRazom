import type {
    ActorRef,
    AgentDto,
    AttachmentDto,
    AuditDto,
    CommentAnchor,
    CommentDto as ServerCommentDto,
    DiffLine,
    GroupDto,
    GrantDto,
    MailMode,
    MailStatus,
    NotificationDto,
    PageDto,
    PageMetaDto,
    PrincipalRefDto,
    ProposalDto,
    ProposalSummaryDto as ServerProposalSummaryDto,
    PrincipalGrantDto,
    PageSummaryDto,
    RevisionDto,
    SearchHit,
    SearchResult,
    Services,
    SpaceDto,
    StartHereItemDto,
    TokenDto,
    TemplateDto,
    TrashItemDto,
    TreeNode,
    UserDto,
    WatchTarget,
} from "../../server/src/contract.js";
import type { Level } from "../../server/src/types.js";

export type {
    ActorRef,
    AgentDto,
    AttachmentDto,
    AuditDto,
    CommentAnchor,
    DiffLine,
    GroupDto,
    GrantDto,
    MailMode,
    MailStatus,
    NotificationDto,
    PageDto,
    PageMetaDto,
    PrincipalRefDto,
    ProposalDto,
    PrincipalGrantDto,
    PageSummaryDto,
    RevisionDto,
    SearchHit,
    SearchResult,
    SpaceDto,
    StartHereItemDto,
    TokenDto,
    TemplateDto,
    TrashItemDto,
    TreeNode,
    UserDto,
    WatchTarget,
    Level,
};

/**
 * A comment as the page shows it. Anchors, threads and edits came later: a server that predates them omits the fields, so the
 * web type keeps them optional and the reader falls back to a plain comment.
 */
export type CommentDto = Omit<ServerCommentDto, "anchor" | "parentId" | "editedAt"> & Partial<Pick<ServerCommentDto, "anchor" | "parentId" | "editedAt">>;

/**
 * A proposal in a list. A server that predates the line counts omits them, so the web type keeps them optional and the
 * list row shows nothing for them.
 */
export type ProposalSummaryDto = Omit<ServerProposalSummaryDto, "addedLines" | "removedLines"> & {
    addedLines?: number | null;
    removedLines?: number | null;
};

/** Request inputs are taken from the service contract so the client cannot drift from it. */
import type { DiscoveryItem } from "./discovery.js";

/** A page on the viewer's review list (mine/stale): the discovery item plus its due date. Mirrors ReviewDueItem on the server. */
export interface ReviewDueItem extends DiscoveryItem {
    reviewIntervalDays: number;
    reviewDueAt: string;
    stale: boolean;
}

export type Directory = Awaited<ReturnType<Services["directory"]>>;
export type CreateSpaceInput = Parameters<Services["createSpace"]>[1];
export type UpdateSpaceInput = Parameters<Services["updateSpace"]>[2];
export type CreatePageInput = Parameters<Services["createPage"]>[1];
export type CreateTemplateInput = Parameters<Services["createTemplate"]>[1];
export type UpdateTemplateInput = Parameters<Services["updateTemplate"]>[2];
export type CopyPageInput = Parameters<Services["copyPage"]>[2];
export type UpdatePageInput = Parameters<Services["updatePage"]>[2];
export type CreateProposalInput = Parameters<Services["createProposal"]>[1];
export type AcceptProposalInput = NonNullable<Parameters<Services["acceptProposal"]>[2]>;
export type RejectProposalInput = NonNullable<Parameters<Services["rejectProposal"]>[2]>;
export type SetGrantInput = Parameters<Services["setGrant"]>[1];
export type CreateUserInput = Parameters<Services["createUser"]>[1];
export type UpdateUserInput = Parameters<Services["updateUser"]>[2];
export type CreateGroupInput = Parameters<Services["createGroup"]>[1];
export type GroupMember = Parameters<Services["setGroupMembers"]>[2][number];
export type CreateAgentInput = Parameters<Services["createAgent"]>[1];
export type UpdateAgentInput = Parameters<Services["updateAgent"]>[2];
export type CreateTokenInput = Parameters<Services["createToken"]>[2];
export type CreatedToken = Awaited<ReturnType<Services["createToken"]>>;
export type AuditQuery = NonNullable<Parameters<Services["listAudit"]>[1]>;
export type ProposalListQuery = NonNullable<Parameters<Services["listProposals"]>[1]>;

export interface Me {
    id: string;
    name: string;
    email: string;
    isAdmin: boolean;
    /** Whether the first-login tour is over for this person. Missing on servers that predate the tour: then it is not shown. */
    tourSeen?: boolean;
}

/** One person's answer to "Чи була сторінка корисною?". Mirrors server/src/page-feedback.ts. */
export interface MyFeedbackDto {
    helpful: boolean;
    comment: string;
}

/** Totals of all answers; sent to editors, the page owner and admins only. */
export interface FeedbackTotalsDto {
    helpful: number;
    notHelpful: number;
}

/** One page of the notifications, newest first; `next` is the cursor of the following one. */
export interface NotificationList {
    items: NotificationDto[];
    next: string | null;
}

/** What is mailed to the person. `available` is false while the wiki itself cannot send mail. */
export interface NotificationMail {
    mail: MailMode;
    available: boolean;
}

/** Acknowledgement of a page. Mirrors server/src/page-acknowledgements.ts. */
export interface AcknowledgementMarkDto {
    at: string;
    pageVersion: number | null;
    imported: boolean;
    statement: string;
}

export interface AudienceRefDto {
    type: "user" | "group";
    id: string;
}

export interface AcknowledgementPersonDto {
    userId: string;
    name: string;
    /** In the audience; false for someone who acknowledged without being asked. */
    asked: boolean;
    marks: AcknowledgementMarkDto[];
}

export interface AcknowledgementDto {
    enabled: boolean;
    statement: string;
    mine: AcknowledgementMarkDto | null;
    report: { audience: (AudienceRefDto & { name: string })[]; people: AcknowledgementPersonDto[] } | null;
}

export interface PageFeedbackDto {
    mine: MyFeedbackDto | null;
    summary: FeedbackTotalsDto | null;
}

/** A page listed under an article. Mirrors RelatedPage in server/src/page-related.ts. */
export interface RelatedPageDto {
    id: string;
    title: string;
    spaceId: string;
    spaceKey: string;
    spaceName: string;
    updatedAt: string;
}

/** A diagram of "Студія схем" linked to a space. Mirrors DiagramDto in server/src/routes/diagrams.ts. */
export interface DiagramDto {
    id: string;
    spaceId: string;
    name: string;
    desc: string;
    nodeCount: number;
    updatedAt: string | null;
    /** Studio editor address, e.g. /studio/#p-<id>. */
    url: string;
    level: Level;
}

export interface CreateDiagramInput {
    name: string;
    desc?: string;
    /** Studio text format or Mermaid; empty means an empty diagram. */
    text?: string;
}

export type ResourceType = "space" | "page";

import messages from "../../studio/client/en.json" with {type:"json"};
// Тільки для системних підписів. Дані користувача перекладати не можна.
export function systemLabel(value:string):string {
    return typeof document!=="undefined" && document.documentElement.lang==="en" && Object.hasOwn(messages,value)
        ? messages[value as keyof typeof messages] : value;
}

export class ApiError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(systemLabel(message));
        this.name = "ApiError";
        this.status = status;
        this.code = code;
    }
}

/** Dispatched on window when an authenticated request gets 401, so the app can return to /login. */
export const UNAUTHORIZED_EVENT = "wrz:unauthorized";

type QueryValue = string | number | boolean | null | undefined;

function query(params?: Record<string, QueryValue>): string {
    if (!params) return "";
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === "") continue;
        search.set(key, String(value));
    }
    const text = search.toString();
    return text ? `?${text}` : "";
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = { method, credentials: "same-origin" };
    if (body !== undefined) {
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify(body);
    }
    return send<T>(path, init);
}

/** Sends a prepared request; errors and empty responses are handled the same way for JSON and uploads. */
async function send<T>(path: string, init: RequestInit): Promise<T> {
    return (await sendWithHeaders<T>(path, init)).body;
}

/** The body and the headers of a response: send() needs only the body, a paged list also reads X-Next-Cursor. */
async function sendWithHeaders<T>(path: string, init: RequestInit): Promise<{ body: T; headers: Headers }> {
    let response: Response;
    try {
        response = await fetch(`/api${path}`, init);
    } catch {
        throw new ApiError(0, "network", "Немає з'єднання з сервером");
    }

    if (response.status === 204) return { body: undefined as T, headers: response.headers };

    const text = await response.text();
    let json: unknown = undefined;
    if (text) {
        try {
            json = JSON.parse(text);
        } catch {
            json = undefined;
        }
    }

    if (!response.ok) {
        const error = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
        if (response.status === 401 && !path.startsWith("/auth/")) {
            window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
        }
        throw new ApiError(
            response.status,
            error?.code ?? "error",
            error?.message ?? `Помилка сервера (${response.status})`,
        );
    }

    return { body: json as T, headers: response.headers };
}

/** One page of a cursor-paged list. The server sends the cursor of the next page in X-Next-Cursor, and only when rows remain. */
interface CursorPage<T> {
    items: T[];
    nextCursor: string | null;
}

async function getCursorPage<T>(path: string, params?: Record<string, QueryValue>): Promise<CursorPage<T>> {
    const { body, headers } = await sendWithHeaders<T[]>(`${path}${query(params)}`, { method: "GET", credentials: "same-origin" });
    return { items: body, nextCursor: headers.get("X-Next-Cursor") || null };
}

/**
 * Every row of a cursor-paged list, in the server's order: follows X-Next-Cursor to the last page. A failed page fails the
 * whole list, so the caller never gets a partial one. A cursor the server repeats is an error, not an endless loop.
 */
async function getAllPages<T>(path: string, params: Record<string, QueryValue> = {}): Promise<T[]> {
    const rows: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
        const page = await getCursorPage<T>(path, { ...params, cursor });
        rows.push(...page.items);
        if (page.nextCursor === null) return rows;
        if (seen.has(page.nextCursor)) throw new ApiError(0, "cursor", "Сервер повернув той самий курсор двічі");
        seen.add(page.nextCursor);
        cursor = page.nextCursor;
    }
}

const get = <T>(path: string) => request<T>("GET", path);
const post = <T>(path: string, body?: unknown) => request<T>("POST", path, body ?? {});
const patch = <T>(path: string, body: unknown) => request<T>("PATCH", path, body);
const put = <T>(path: string, body: unknown) => request<T>("PUT", path, body);
const del = (path: string) => request<void>("DELETE", path);
const watchPath = ({ type, id }: WatchTarget) => `/${type}s/${encodeURIComponent(id)}/watch`;

function proposalQuery(params?: ProposalListQuery): Record<string, QueryValue> | undefined {
    if (!params) return undefined;
    return {
        status: params.status,
        spaceId: params.spaceId,
        pageId: params.pageId,
        mine: params.mine ? "1" : undefined,
        limit: params.limit,
        cursor: params.cursor,
    };
}

export const api = {
    // ---- auth
    setupStatus: () => get<{ available: boolean }>("/auth/setup"),
    setup: (email: string, name: string, password: string, options?: {workspaceName:string;spaceName:string;language:"uk"|"en";colorScheme:"auto"|"light"|"dark";density:"compact"|"comfortable";attachmentsEnabled:boolean;commentsEnabled:boolean}) => post<{ spaceKey: string }>("/auth/setup", { email, name, password, options }),
    login: (email: string, password: string) => post<Me>("/auth/login", { email, password }),
    changePassword: (currentPassword: string, newPassword: string) => post<void>("/auth/password", { currentPassword, newPassword }),
    logoutAll: () => post<void>("/auth/logout-all"),
    logout: () => post<void>("/auth/logout"),
    me: () => get<Me>("/auth/me"),
    /** Ends the first-login tour for the signed-in person. */
    markTourSeen: () => post<void>("/auth/tour", { seen: true }),

    // ---- directory
    directory: () => get<Directory>("/directory"),

    // ---- spaces
    listSpaces: () => get<SpaceDto[]>("/spaces"),
    createSpace: (input: CreateSpaceInput) => post<SpaceDto>("/spaces", input),
    getSpace: (idOrKey: string) => get<SpaceDto>(`/spaces/${encodeURIComponent(idOrKey)}`),
    updateSpace: (id: string, input: UpdateSpaceInput) => patch<SpaceDto>(`/spaces/${encodeURIComponent(id)}`, input),
    getTree: (spaceId: string) => get<TreeNode[]>(`/spaces/${encodeURIComponent(spaceId)}/tree`),
    /** Pinned pages the viewer can read, in pin order (at most 6). Older servers answer 404. */
    getStartHere: (spaceId: string) => get<StartHereItemDto[]>(`/spaces/${encodeURIComponent(spaceId)}/start-here`),
    /** Update time and author of each readable page, joined to the tree by id. Older servers answer 404. */
    getPagesMeta: (spaceId: string) => get<PageMetaDto[]>(`/spaces/${encodeURIComponent(spaceId)}/pages-meta`),
    exportSpace: (spaceId: string) => get<{ path: string; contentMd: string }[]>(`/spaces/${encodeURIComponent(spaceId)}/export`),

    // ---- pages
    exportPage: (id:string) => get<{title:string;contentMd:string}>(`/pages/${encodeURIComponent(id)}/export`),
    getPage: (id: string) => get<PageDto>(`/pages/${encodeURIComponent(id)}`),
    createPage: (input: CreatePageInput) => post<PageDto>("/pages", input),
    updatePage: (id: string, input: UpdatePageInput) => patch<PageDto>(`/pages/${encodeURIComponent(id)}`, input),
    copyPage: (id: string, input: CopyPageInput) => post<PageDto>(`/pages/${encodeURIComponent(id)}/copy`, input),
    movePage: (id: string, parentId: string | null, position?: number) =>
        post<PageDto>(`/pages/${encodeURIComponent(id)}/move`, { parentId, position }),
    deletePage: (id: string) => del(`/pages/${encodeURIComponent(id)}`),
    listTemplates: (spaceId: string) => get<TemplateDto[]>(`/spaces/${encodeURIComponent(spaceId)}/templates`),
    createTemplate: (input: CreateTemplateInput) => post<TemplateDto>("/templates", input),
    updateTemplate: (id: string, input: UpdateTemplateInput) => patch<TemplateDto>(`/templates/${encodeURIComponent(id)}`, input),
    deleteTemplate: (id: string) => del(`/templates/${encodeURIComponent(id)}`),
    listTrash: (spaceId: string) => get<TrashItemDto[]>(`/spaces/${encodeURIComponent(spaceId)}/trash`),
    undeletePage: (id: string) => post<PageDto>(`/pages/${encodeURIComponent(id)}/undelete`),
    /** The version the reviewer is looking at; the server refuses (409) when the page has moved on since. */
    verifyPage: (id: string, baseVersion: number) => post<PageDto>(`/pages/${encodeURIComponent(id)}/verify`, { baseVersion }),
    listStale: (params?: { spaceId?: string; limit?: number }) => get<PageSummaryDto[]>(`/stale${query(params)}`),
    countStale: (params?: { spaceId?: string }) => get<{ count: number }>(`/stale/count${query(params)}`).then((r) => r.count),

    // ---- home: the viewer's own drafts, and their pages whose review is due (server/src/discovery.ts, at most 20)
    listMyDrafts: (limit?: number) => get<DiscoveryItem[]>(`/discovery/mine/drafts${query({ limit })}`),
    listMyStale: (limit?: number) => get<ReviewDueItem[]>(`/discovery/mine/stale${query({ limit })}`),

    // ---- attachments (the file is sent as multipart field "file"; the browser sets the boundary)
    listAttachments: (pageId: string) => get<AttachmentDto[]>(`/pages/${encodeURIComponent(pageId)}/attachments`),
    uploadAttachment: (pageId: string, file: File) => {
        const form = new FormData();
        form.append("file", file, file.name);
        return send<AttachmentDto>(`/pages/${encodeURIComponent(pageId)}/attachments`, { method: "POST", credentials: "same-origin", body: form });
    },
    deleteAttachment: (id: string) => del(`/attachments/${encodeURIComponent(id)}`),

    // ---- diagrams (Студія схем)
    listDiagrams: (spaceId: string) => get<DiagramDto[]>(`/spaces/${encodeURIComponent(spaceId)}/diagrams`),
    createDiagram: (spaceId: string, input: CreateDiagramInput) => post<DiagramDto>(`/spaces/${encodeURIComponent(spaceId)}/diagrams`, input),

    // ---- revisions
    listRevisions: (pageId: string) => get<RevisionDto[]>(`/pages/${encodeURIComponent(pageId)}/revisions`),
    getRevision: (pageId: string, version: number) => get<RevisionDto>(`/pages/${encodeURIComponent(pageId)}/revisions/${version}`),
    diff: (pageId: string, from: number, to: number) => get<DiffLine[]>(`/pages/${encodeURIComponent(pageId)}/diff${query({ from, to })}`),
    restoreRevision: (pageId: string, version: number) =>
        post<PageDto>(`/pages/${encodeURIComponent(pageId)}/revisions/${version}/restore`),

    // ---- reader feedback and related pages (server/src/routes/page-feedback.ts)
    pageFeedback: (pageId: string) => get<PageFeedbackDto>(`/pages/${encodeURIComponent(pageId)}/feedback`),
    saveFeedback: (pageId: string, input: { helpful: boolean; comment?: string }) =>
        put<PageFeedbackDto>(`/pages/${encodeURIComponent(pageId)}/feedback`, input),
    // ---- acknowledgement (server/src/routes/page-acknowledgements.ts)
    pageAcknowledgement: (pageId: string) => get<AcknowledgementDto>(`/pages/${encodeURIComponent(pageId)}/acknowledgement`),
    setAcknowledgement: (pageId: string, input: { statement?: string; audience: AudienceRefDto[] }) =>
        put<AcknowledgementDto>(`/pages/${encodeURIComponent(pageId)}/acknowledgement`, input),
    removeAcknowledgement: (pageId: string) => del(`/pages/${encodeURIComponent(pageId)}/acknowledgement`),
    /** Asks again those who have not acknowledged; `reminded` leaves out people asked within the last hour. */
    remindToAcknowledge: (pageId: string) => post<{ reminded: number }>(`/pages/${encodeURIComponent(pageId)}/acknowledgement/remind`).then((r) => r.reminded),
    acknowledge: (pageId: string, version: number) => post<AcknowledgementDto>(`/pages/${encodeURIComponent(pageId)}/acknowledgement/confirm`, { version }),
    relatedPages: (pageId: string, limit = 5) => get<RelatedPageDto[]>(`/pages/${encodeURIComponent(pageId)}/related${query({ limit })}`),

    // ---- notifications (server/src/routes/notifications.ts)
    listNotifications: (cursor?: string) => get<NotificationList>(`/notifications${query({ cursor })}`),
    countUnread: () => get<{ unread: number }>("/notifications/count").then((r) => r.unread),
    /** Answers how many stay unread. */
    readNotifications: (which: { ids: string[] } | { commentId: string } | { until: string }) => post<{ unread: number }>("/notifications/read", which).then((r) => r.unread),
    notificationMail: () => get<NotificationMail>("/notifications/mail"),
    setNotificationMail: (mail: MailMode) => put<void>("/notifications/mail", { mail }),
    isWatching: (target: WatchTarget) => get<{ watching: boolean }>(watchPath(target)).then((r) => r.watching),
    setWatching: (target: WatchTarget, on: boolean) => request<{ watching: boolean }>(on ? "PUT" : "DELETE", watchPath(target)).then((r) => r.watching),

    // ---- comments
    /** Every comment of the page, oldest first: the server sends up to 200 per request, so the cursor is followed to the end. */
    listComments: (pageId: string) => getAllPages<CommentDto>(`/pages/${encodeURIComponent(pageId)}/comments`, { limit: 200 }),
    countComments: (pageId: string) => get<{ count: number }>(`/pages/${encodeURIComponent(pageId)}/comments/count`).then((r) => r.count),
    // The anchor is sent only when there is one, so a plain comment sends the same body as before.
    addComment: (pageId: string, body: string, anchor?: CommentAnchor) =>
        post<CommentDto>(`/pages/${encodeURIComponent(pageId)}/comments`, anchor ? { body, anchor } : { body }),
    replyToComment: (pageId: string, parentId: string, body: string) => post<CommentDto>(`/pages/${encodeURIComponent(pageId)}/comments`, { body, parentId }),
    updateComment: (commentId: string, body: string) => patch<CommentDto>(`/comments/${encodeURIComponent(commentId)}`, { body }),
    deleteComment: (commentId: string) => del(`/comments/${encodeURIComponent(commentId)}`),
    resolveComment: (commentId: string, resolved: boolean) => patch<CommentDto>(`/comments/${encodeURIComponent(commentId)}`, { resolved }),

    // ---- proposals
    listProposals: (params?: ProposalListQuery) => get<ProposalSummaryDto[]>(`/proposals${query(proposalQuery(params))}`),
    /** One page of the list, and the cursor of the next page (null when the list ends). */
    listProposalPage: (params?: ProposalListQuery) => getCursorPage<ProposalSummaryDto>("/proposals", proposalQuery(params)),
    /** Every row of the list: the server's pages are followed to the end, so the caller never gets a partial list. */
    listAllProposals: (params?: ProposalListQuery) => getAllPages<ProposalSummaryDto>("/proposals", proposalQuery(params)),
    countProposals: (params?: ProposalListQuery) =>
        get<{ count: number }>(`/proposals/count${query(proposalQuery(params))}`).then((r) => r.count),
    createProposal: (input: CreateProposalInput) => post<ProposalDto>("/proposals", input),
    getProposal: (id: string) => get<ProposalDto>(`/proposals/${encodeURIComponent(id)}`),
    acceptProposal: (id: string, input?: AcceptProposalInput) => post<ProposalDto>(`/proposals/${encodeURIComponent(id)}/accept`, input ?? {}),
    rejectProposal: (id: string, input?: RejectProposalInput) => post<ProposalDto>(`/proposals/${encodeURIComponent(id)}/reject`, input ?? {}),
    withdrawProposal: (id: string) => post<ProposalDto>(`/proposals/${encodeURIComponent(id)}/withdraw`),

    // ---- search
    search: (q: string, params?: { spaceId?: string; limit?: number }) => get<SearchHit[]>(`/search${query({ q, ...params })}`),
    /** Same search with hits, the typo suggestion, the total and the time (GET /api/search?meta=1). */
    searchMeta: (q: string, params?: { spaceId?: string; limit?: number }) => get<SearchResult>(`/search${query({ q, meta: "1", ...params })}`),

    // ---- grants
    // every grant of one principal (workspace admins), with the space and the resource title
    listPrincipalGrants: (principalType: "user" | "agent" | "group", principalId: string) =>
        get<PrincipalGrantDto[]>(`/admin/grants${query({ principalType, principalId })}`),
    listGrants: (resourceType: ResourceType, resourceId: string) =>
        get<GrantDto[]>(`/grants${query({ resourceType, resourceId })}`),
    setGrant: (input: SetGrantInput) => post<GrantDto>("/grants", input),
    removeGrant: (id: string) => del(`/grants/${encodeURIComponent(id)}`),
    effectiveLevel: (params: {
        principalType: "user" | "agent";
        principalId: string;
        resourceType: ResourceType;
        resourceId: string;
    }) => get<{ level: Level }>(`/grants/effective${query(params)}`),

    // ---- admin: users
    listUsers: () => get<UserDto[]>("/admin/users"),
    createUser: (input: CreateUserInput) => post<UserDto>("/admin/users", input),
    updateUser: (id: string, input: UpdateUserInput) => patch<UserDto>(`/admin/users/${encodeURIComponent(id)}`, input),

    // ---- admin: groups
    listGroups: () => get<GroupDto[]>("/admin/groups"),
    createGroup: (input: CreateGroupInput) => post<GroupDto>("/admin/groups", input),
    /** expectedMembers: the membership the editor loaded; the server refuses (409) when the group changed since. */
    setGroupMembers: (id: string, members: GroupMember[], expectedMembers?: GroupMember[]) =>
        put<GroupDto>(`/admin/groups/${encodeURIComponent(id)}/members`, { members, expectedMembers }),

    // ---- admin: agents and tokens
    pageLinks: (id: string) => get<{id:string;title:string;spaceId:string;direction:"incoming"|"outgoing"}[]>(`/pages/${encodeURIComponent(id)}/links`),
    agentRequests: () => get<{id:string;agent:string;key:string;space:string|null;spaceId:string|null;requested:string;reason:string}[]>("/admin/agent-requests"),
    decideRequest: (id:string,spaceId:string|null) => post(`/admin/agent-requests/${encodeURIComponent(id)}`,{spaceId}),
    listAgents: () => get<AgentDto[]>("/admin/agents"),
    createAgent: (input: CreateAgentInput) => post<AgentDto>("/admin/agents", input),
    updateAgent: (id: string, input: UpdateAgentInput) => patch<AgentDto>(`/admin/agents/${encodeURIComponent(id)}`, input),
    listTokens: (agentId: string) => get<TokenDto[]>(`/admin/agents/${encodeURIComponent(agentId)}/tokens`),
    createToken: (agentId: string, input: CreateTokenInput) => post<CreatedToken>(`/admin/agents/${encodeURIComponent(agentId)}/tokens`, input),
    revokeToken: (tokenId: string) => del(`/admin/tokens/${encodeURIComponent(tokenId)}`),

    // ---- admin: audit
    systemMetrics: () => get<{
        rssMb: number;
        averageCpuCores: number;
        appDiskFreeBytes: number | null;
        eventLoop: { p99Ms: number };
        db: { mode: "pglite" } | { total: number; max: number; waiting: number };
        limits: { agentSlotsInUse: number; attachmentSlotsInUse: number };
    }>("/admin/metrics"),
    listAudit: (params?: AuditQuery) => get<AuditDto[]>(`/admin/audit${query(params)}`),
};

/** What the hover card of a link to a page shows. spaceIcon is optional: a server without it still gives a card. */
export interface PagePreviewDto {
    id: string;
    title: string;
    spaceId: string;
    spaceKey: string;
    spaceName: string;
    spaceIcon?: string;
    excerpt: string;
    owner: ActorRef | null;
    updatedAt: string;
}

/** The preview of a page. A page the reader cannot see answers 404, the same as a missing one. */
export const fetchPagePreview = (pageId: string) => get<PagePreviewDto>(`/pages/${encodeURIComponent(pageId)}/preview`);
