import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Box, Button, Drawer, Skeleton, Tabs } from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import { useReducedMotion } from "motion/react";
import { IconMessage, IconArrowUp, IconGitPullRequest, IconHistory, IconPaperclip } from "@tabler/icons-react";
import { api, ApiError, type CommentAnchor, type DiagramDto, type PageDto, type SpaceDto } from "../api";
import { discovery } from "../discovery";
import { forgetPreview } from "../editor/readmode/previewCache";
import { AppPage, ConfirmModal, EmptyState, ErrorAlert, LoadingLines } from "../components/Common";
import { CreatePageModal } from "../components/CreatePageModal";
import { DiagramPickerModal } from "../components/DiagramPickerModal";
import { diagramHref, escapeLinkLabel } from "../diagrams";
import { useMe } from "../components/AuthContext";
import { CopyPageModal } from "../components/CopyPageModal";
import { MovePageModal } from "../components/MovePageModal";
import { SaveTemplateModal } from "../components/SaveTemplateModal";
import { PageActionBar, type PageTabValue } from "../components/PageActionBar";
import { PageAttachmentsTab } from "../components/PageAttachmentsTab";
import { PageEditForm, type PageEditValues } from "../components/PageEditForm";
import { PageHistoryTab } from "../components/PageHistoryTab";
import { PageMetaLine } from "../components/PageMeta";
import { useAiPanel, useAiStatus } from "../ai";
import { useAiFeature, useSettings } from "../settings/SettingsProvider";
import { PageProposalsTab } from "../components/PageProposalsTab";
import { PageSettingsDrawer } from "../components/PageSettingsDrawer";
import { PageToc, useHashScroll, usePageHeadings } from "../components/PageToc";
import { ChildPages } from "../components/ChildPages";
import { Breadcrumbs } from "../components/page/Breadcrumbs";
import { HeadingAnchors } from "../components/page/HeadingAnchors";
import { PageFooter } from "../components/page/PageFooter";
import { PageIconCover } from "../components/page/PageIconCover";
import { PageNeighbours } from "../components/page/PageNeighbours";
import { ReadingProgress } from "../components/page/ReadingProgress";
import { CommentMarkers } from "../components/page/CommentMarkers";
import { SelectionCommentButton } from "../components/page/SelectionCommentButton";
import { locateQuote, revealCommentCard, showQuote, type PickedQuote } from "../components/page/commentAnchor";
import { FocusModeHint } from "../components/page/FocusModeHint";
import { useFocusMode } from "../hooks/useFocusMode";
import { CommentsPanel } from "../components/page/comments/CommentsPanel";
import { useCommentQuote } from "../components/page/comments/useCommentQuote";
import { useNoticeVisit } from "../components/notices/useNoticeVisit";
import { useLinkedComment } from "../components/page/comments/useLinkedComment";
import { EMPTY_COMMENT_DRAFT, type CardDrafts, type CommentDraft } from "../components/page/comments/commentDraft";
import { PermissionsDrawer } from "../components/PermissionsDrawer";
import { RichEditor } from "../components/RichEditor";
import { useSpaceContext, type TreeCache } from "../components/SpaceContext";
import { downloadMarkdownBundle } from "../exportMarkdown";
import { useAsync } from "../hooks";
import { atLeast } from "../levels";
import { refreshUnread } from "../notices";
import { isConflict, notifyConflict, notifyError, notifySuccess } from "../notify";
// Edit mode's layout (.page-edit, the single-column grid) is styled by editor.css. A page can open straight into edit mode
// (?edit=1) before the editor chunk has been fetched, so this page imports the stylesheet too.
import "../styles/editor.css";

type Mode = "view" | "edit" | "propose";

interface HeaderInfo {
    title: string;
    ancestors: { id: string; title: string }[];
}

/** Space shown in the breadcrumbs. `icon` is null while only the cached tree is known. */
interface SpaceCrumb {
    key: string;
    name: string;
    icon: string | null;
}

export function PagePage() {
    const { pageId = "" } = useParams();
    // Keyed by page id so switching pages resets all local state (mode, tabs, drawers).
    return <PageScreen key={pageId} pageId={pageId} />;
}

function PageScreen({ pageId }: { pageId: string }) {
    const navigate = useNavigate();
    const me = useMe();
    const [searchParams, setSearchParams] = useSearchParams();
    const { hash } = useLocation();
    const { space: contextSpace, treeCache, setSpace, bumpTree, diagramRev, bumpProposals } = useSpaceContext();

    const pageState = useAsync(() => api.getPage(pageId), [pageId]);
    const ai = useAiPanel();
    const aiStatus = useAiStatus();
    const aiPage = useAiFeature("featurePage");
    const { settings } = useSettings();
    const page = pageState.data;

    const spaceState = useAsync(page ? () => api.getSpace(page.spaceId) : null, [page?.spaceId]);
    const space = spaceState.data;
    useEffect(() => {
        if (space) setSpace(space);
    }, [space, setSpace]);

    // Diagrams of the space: names for the diagram cards and the list for "Вставити схему".
    const diagrams = useAsync(page ? () => api.listDiagrams(page.spaceId) : null, [page?.spaceId, diagramRev]);
    // Comments load with the page: the rail, the drawer and the top bar share the same list and count.
    const comments = useAsync(page ? () => api.listComments(page.id) : null, [page?.id]);
    // The total comes from the count endpoint. The list holds every comment (api.listComments follows the pages), so the count refreshes whenever the list grows.
    const commentTotal = useAsync(page ? () => api.countComments(page.id) : null, [page?.id, comments.data?.length]);
    const commentCount = commentTotal.data ?? comments.data?.length;

    const [mode, setMode] = useState<Mode>("view");
    const [saving, setSaving] = useState(false);
    const [mutating, setMutating] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [tab, setTab] = useState<string | null>("attachments");

    // The reading column and its tabs: the table of contents reads headings from the body; tabs scroll into view.
    const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
    const headings = usePageHeadings(bodyEl, mode === "view");
    useHashScroll(headings);
    const tabsRef = useRef<HTMLElement>(null);
    // Focus mode: the article alone, in view mode on wide screens (hooks/useFocusMode.ts).
    const wide = useMediaQuery("(min-width: 768px)") ?? false;
    const focus = useFocusMode(mode === "view" && wide);

    const [createOpened, createHandlers] = useDisclosure(false);
    const [copyOpened, copyHandlers] = useDisclosure(false);
    const [templateOpened, templateHandlers] = useDisclosure(false);
    const [moveOpened, moveHandlers] = useDisclosure(false);
    const [settingsOpened, settingsHandlers] = useDisclosure(false);
    const [permsOpened, permsHandlers] = useDisclosure(false);
    const [deleteOpened, deleteHandlers] = useDisclosure(false);
    const [pickerOpened, pickerHandlers] = useDisclosure(false);
    // Comments below 1200px: a drawer. On wide screens the rail composer takes focus instead.
    const [commentsOpened, commentsHandlers] = useDisclosure(false);
    // The unsent comment lives here, not in the composer: the drawer below 1200px unmounts its content on close, and the
    // rail composer unmounts when the page leaves view mode. Like the rest of this screen, it resets when the page changes.
    const [commentDraft, setCommentDraft] = useState<CommentDraft>(EMPTY_COMMENT_DRAFT);
    const [cardDrafts, setCardDrafts] = useState<CardDrafts>({});
    // The quote a selection in the article put into the composer. Like the draft, it survives closing the drawer; leaving the
    // reading view clears it (useCommentQuote).
    const [commentAnchor, setCommentAnchor] = useCommentQuote(mode === "view");
    const [showThread, setShowThread] = useState(false);
    const focusThread = () => {
        setShowThread(true);
        requestAnimationFrame(() => railComposerRef.current?.focus());
    };
    const railComposerRef = useRef<HTMLTextAreaElement>(null);
    const drawerComposerRef = useRef<HTMLTextAreaElement>(null);
    const reduceMotion = useReducedMotion();

    // While the page request runs, the header uses the sidebar's tree cache so the title does not jump.
    const cachedInfo = useMemo(() => (treeCache ? cachedHeader(treeCache, pageId) : null), [treeCache, pageId]);
    const header: HeaderInfo | null = page ? { title: page.title, ancestors: page.breadcrumbs } : cachedInfo;
    const spaceCrumb: SpaceCrumb | null = page
        ? { key: page.spaceKey, name: space ? space.name : page.spaceKey, icon: space ? space.icon : null }
        : cachedSpaceCrumb(treeCache, contextSpace);

    const canEdit = page ? atLeast(page.level, "edit") : false;
    const canPropose = page ? atLeast(page.level, "propose") : false;
    const canComment = page ? atLeast(page.level, "comment") : false;
    const isPageAdmin = page?.level === "admin";
    const managesTemplates = me.isAdmin || (contextSpace?.id === page?.spaceId && contextSpace?.level === "admin");

    // Entering from "create page" opens the editor straight away (?edit=1).
    const wantsEdit = searchParams.get("edit") === "1";
    useEffect(() => {
        if (!page || !wantsEdit) return;
        if (canEdit) setMode("edit");
        setSearchParams({}, { replace: true });
    }, [page, wantsEdit, canEdit, setSearchParams]);

    // Opening a page counts as one view. The flag keeps saves and reloads of the same screen from counting again.
    const viewRecorded = useRef(false);
    useEffect(() => {
        if (!page || mode !== "view" || viewRecorded.current) return;
        viewRecorded.current = true;
        void discovery.recordView(page.id).then(refreshUnread);
    }, [page, mode]);

    // The "e" shortcut from the shell: same as "Редагувати", or the proposal form when the reader cannot edit.
    useEffect(() => {
        const onEditPage = () => {
            if (mode !== "view" || !page) return;
            if (canEdit) setMode("edit");
            else if (canPropose) setMode("propose");
        };
        window.addEventListener("wrz:edit-page", onEditPage);
        return () => window.removeEventListener("wrz:edit-page", onEditPage);
    }, [mode, page, canEdit, canPropose]);

    /** Comments icon and "#comments" / "?tab=comments" links: the rail composer on wide screens, the drawer below 1200px. */
    const openComments = () => {
        if (window.matchMedia("(min-width: 1200px)").matches) {
            focusThread();
        } else {
            commentsHandlers.open();
        }
    };

    /** "Коментувати" on a selection: the quote goes into the composer, and the composer takes focus. */
    const commentOnSelection = (quote: PickedQuote) => {
        setCommentAnchor(quote);
        if (window.matchMedia("(min-width: 1200px)").matches) {
            focusThread();
        } else {
            commentsHandlers.open();
            // The drawer's focus trap moves focus to its close button when the sheet opens, so the composer takes focus
            // once the slide has finished (its transition is 200ms).
            window.setTimeout(() => drawerComposerRef.current?.focus(), reduceMotion ? 0 : 260);
        }
    };

    /**
     * A marker in the article: its oldest open comment is shown and flashed. The rail shows it on wide screens. Where no copy
     * of the card is on screen (below 1200px, or the rail hidden by focus mode) the drawer opens instead.
     */
    const revealComment = (commentId: string) => {
        const reduce = !!reduceMotion;
        const revealInDrawer = () => {
            commentsHandlers.open();
            // The drawer's content mounts after its slide starts, so the card is looked for once the slide has finished.
            window.setTimeout(() => revealCommentCard(commentId, reduce), reduce ? 0 : 260);
        };
        if (!window.matchMedia("(min-width: 1200px)").matches) {
            revealInDrawer();
            return;
        }
        requestAnimationFrame(() => {
            if (!revealCommentCard(commentId, reduce)) revealInDrawer();
        });
    };

    /** "Показати в тексті": the quote is scrolled to and marked. The drawer closes first, since it covers the article. */
    const showAnchorInText = (anchor: CommentAnchor) => {
        if (!window.matchMedia("(min-width: 1200px)").matches) commentsHandlers.close();
        const located = bodyEl ? locateQuote(bodyEl, anchor) : null;
        if (located) showQuote(located, !!reduceMotion);
    };

    // Deep links that used to open the comments tab now open the rail composer or the drawer, once per screen.
    const commentsLinkHandled = useRef(false);
    useEffect(() => {
        if (!page || commentsLinkHandled.current) return;
        if (searchParams.get("tab") !== "comments" && hash !== "#comments") return;
        commentsLinkHandled.current = true;
        openComments();
    }, [page, hash, searchParams]);

    useNoticeVisit(mode === "view", pageState.reload);

    const linkedComment = useLinkedComment(comments, { ready: mode === "view", delayMs: reduceMotion ? 0 : 260, reveal: revealComment });

    if (pageState.error !== undefined && page === undefined) {
        if (pageState.error instanceof ApiError && pageState.error.status === 404) {
            return (
                <AppPage>
                    <EmptyState
                        title="Сторінку не знайдено"
                        description="Вона могла бути видалена або у вас немає доступу до неї."
                        action={
                            <Button variant="default" component={Link} to="/">
                                На головну
                            </Button>
                        }
                    />
                </AppPage>
            );
        }
        return (
            <AppPage>
                <ErrorAlert error={pageState.error} title="Не вдалося завантажити сторінку" />
            </AppPage>
        );
    }

    const reloadPage = () => {
        setMode("view");
        pageState.reload();
    };

    const applyUpdated = (updated: PageDto) => {
        // A hover card of this page in this tab must show the saved title and text, not the copy from before the save.
        forgetPreview(updated.id);
        pageState.setData(updated);
        bumpTree();
    };

    // Icon and cover save at once, outside the edit form: the change shows first and is taken back, with a notice, when the
    // server refuses it. A success goes through applyUpdated, which also refreshes the tree (its icons).
    const saveAppearance = async (patch: { icon?: string; cover?: string }) => {
        if (!page) return;
        // Only the fields this change touches are put back, and onto the page as it is by then: another save may have
        // landed meanwhile, and its icon, cover or content must stay.
        const before: { icon?: string; cover?: string } = {};
        if (patch.icon !== undefined) before.icon = page.icon;
        if (patch.cover !== undefined) before.cover = page.cover;
        pageState.setData((latest) => ({ ...latest, ...patch }));
        try {
            applyUpdated(await api.updatePage(page.id, patch));
        } catch (error) {
            pageState.setData((latest) => ({ ...latest, ...before }));
            notifyError(error, "Не вдалося зберегти іконку або обкладинку");
        }
    };

    // Both resolve to whether the server accepted the change; the edit form keeps its local draft unless it did.
    const saveEdit = async (values: PageEditValues): Promise<boolean> => {
        if (!page) return false;
        setSaving(true);
        try {
            const updated = await api.updatePage(page.id, {
                baseVersion: values.baseVersion,
                title: values.title,
                contentMd: values.contentMd,
                message: values.message || undefined,
            });
            setMode("view");
            applyUpdated(updated);
            notifySuccess("Сторінку збережено");
            return true;
        } catch (error) {
            if (isConflict(error)) {
                notifyConflict(reloadPage);
            } else {
                notifyError(error, "Не вдалося зберегти сторінку");
            }
            return false;
        } finally {
            setSaving(false);
        }
    };

    const submitProposal = async (values: PageEditValues): Promise<boolean> => {
        if (!page) return false;
        setSaving(true);
        try {
            await api.createProposal({
                kind: "edit",
                pageId: page.id,
                baseVersion: values.baseVersion,
                title: values.title,
                contentMd: values.contentMd,
                rationale: values.message || undefined,
            });
            bumpProposals();
            setMode("view");
            pageState.reload();
            notifySuccess("Пропозицію надіслано на розгляд");
            return true;
        } catch (error) {
            notifyError(error, "Не вдалося надіслати пропозицію");
            return false;
        } finally {
            setSaving(false);
        }
    };

    const verify = async () => {
        if (!page) return;
        setMutating(true);
        try {
            applyUpdated(await api.verifyPage(page.id, page.version));
            notifySuccess("Сторінку позначено як перевірену");
        } catch (error) {
            notifyError(error, "Не вдалося позначити перевірку");
        } finally {
            setMutating(false);
        }
    };

    /** Appends a link to the diagram at the end of the page through the normal edit flow (PATCH with baseVersion). */
    const insertDiagram = async (diagram: DiagramDto) => {
        if (!page) return;
        setMutating(true);
        try {
            const link = `[Схема: ${escapeLinkLabel(diagram.name)}](${diagramHref(diagram.id)})`;
            const body = page.contentMd.trimEnd();
            const contentMd = body ? `${body}\n\n${link}\n` : `${link}\n`;
            applyUpdated(
                await api.updatePage(page.id, {
                    baseVersion: page.version,
                    contentMd,
                    message: `Вставлено схему «${diagram.name}»`,
                }),
            );
            pickerHandlers.close();
            notifySuccess(`Схему «${diagram.name}» вставлено в сторінку`, "Схему вставлено");
        } catch (error) {
            if (isConflict(error)) {
                notifyConflict(reloadPage);
            } else {
                notifyError(error, "Не вдалося вставити схему");
            }
        } finally {
            setMutating(false);
        }
    };

    const remove = async () => {
        if (!page) return;
        setDeleting(true);
        try {
            await api.deletePage(page.id);
            bumpTree();
            deleteHandlers.close();
            notifySuccess("Сторінку видалено");
            navigate(`/s/${page.spaceKey}`, { replace: true });
        } catch (error) {
            notifyError(error, "Не вдалося видалити сторінку");
        } finally {
            setDeleting(false);
        }
    };

    const exportSpace = async () => {
        if (!page) return;
        try {
            const files = await api.exportSpace(page.spaceId);
            downloadMarkdownBundle(`${page.spaceKey}.md`, files);
        } catch (error) {
            notifyError(error, "Не вдалося експортувати простір");
        }
    };

    /** Switches to a tab and brings the tab area into view. */
    const openTab = (value: PageTabValue) => {
        setTab(value);
        const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        tabsRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    };

    const copyLink = async () => {
        if (!page) return;
        try {
            await navigator.clipboard.writeText(`${window.location.origin}/p/${page.id}`);
            notifySuccess("Посилання скопійовано", "Скопійовано");
        } catch (error) {
            notifyError(error, "Не вдалося скопіювати посилання");
        }
    };

    // The sidebar tree of this space supplies the siblings for the crumb menus. A cache of another space is not used.
    const siblingNodes = page && treeCache?.spaceId === page.spaceId ? treeCache.nodes : null;
    const topBar = (
        <div className="page-topbar">
            {settings.appearance.showBreadcrumbs &&
                (header || spaceCrumb ? (
                    <Breadcrumbs space={spaceCrumb} ancestors={header?.ancestors ?? []} title={header?.title ?? null} nodes={siblingNodes} />
                ) : (
                    <div className="page-crumbs">
                        <Skeleton h={16} w={240} radius="sm" />
                    </div>
                ))}
            <div className="page-topbar-actions">
                {page ? (
                    <PageActionBar
                        pageId={page.id}
                        page={page}
                        canEdit={canEdit}
                        canPropose={canPropose}
                        isPageAdmin={isPageAdmin}
                        hasReviewInterval={page.reviewIntervalDays !== null}
                        verifying={mutating}
                        commentsCount={commentCount}
                        onOpenTab={openTab}
                        onOpenComments={openComments}
                        onFocusMode={focus.toggle}
                        onCopyLink={() => void copyLink()}
                        onEdit={() => setMode("edit")}
                        onPropose={() => setMode("propose")}
                        onVerify={() => void verify()}
                        onCreateChild={createHandlers.open}
                        onCopy={copyHandlers.open}
                        onSaveTemplate={managesTemplates ? templateHandlers.open : undefined}
                        onMove={moveHandlers.open}
                        onInsertDiagram={pickerHandlers.open}
                        onSettings={settingsHandlers.open}
                        onExport={() => void exportSpace()}
                        onPermissions={permsHandlers.open}
                        onDelete={deleteHandlers.open}
                        onAi={aiStatus.enabled && aiPage ? () => ai.openPage({ id: page.id, title: page.title }) : undefined}
                    />
                ) : (
                    <Skeleton h={36} w={260} radius="md" />
                )}
            </div>
        </div>
    );

    // The rail (table of contents and comments) exists only while reading; edit mode is a single column.
    const isReading = mode === "view";

    return (
        <AppPage width="wide">
            {isReading && topBar}
            {isReading && focus.active && <FocusModeHint onExit={focus.exit} />}

            <div className={`page-layout${isReading ? " has-rail" : ""}`}>
                <div className="page-main">
                    {isReading && (
                        <>
                            <ReadingProgress target={bodyEl} />
                            {page && <HeadingAnchors root={bodyEl} pageId={page.id} />}
                            <SelectionCommentButton article={bodyEl} enabled={canComment} onComment={commentOnSelection} />

                            <header className="page-head">
                                {page && <PageIconCover page={page} canEdit={canEdit} onSave={(patch) => void saveAppearance(patch)} />}
                                {header ? <h1 className="page-title">{header.title || "Без назви"}</h1> : <Skeleton h={40} w="60%" radius="sm" />}
                                {page ? <PageMetaLine page={page} /> : <Skeleton h={16} w="40%" mt={16} radius="sm" />}
                            </header>

                            <Box className="page-body" ref={setBodyEl}>
                                {page ? <ReadingBody page={page} diagrams={diagrams.data} /> : <LoadingLines rows={6} />}
                            </Box>
                            {page && <CommentMarkers article={bodyEl} comments={comments.data} onReveal={revealComment} />}

                            {page && settings.appearance.showChildPages && <ChildPages key={page.id} spaceId={page.spaceId} pageId={page.id} />}

                            {page && <PageFooter page={page} />}

                            {page && <PageNeighbours pageId={page.id} />}

                            {page && (
                                <section ref={tabsRef} className="page-discussion" aria-label="Вкладення, історія та пропозиції">
                                    <Tabs value={tab} onChange={setTab} className="page-tabs">
                                        <Tabs.List>
                                            <Tabs.Tab value="attachments" leftSection={<IconPaperclip size={16} stroke={1.6} />}>
                                                Вкладення
                                            </Tabs.Tab>
                                            <Tabs.Tab value="history" leftSection={<IconHistory size={16} stroke={1.6} />}>
                                                Історія
                                            </Tabs.Tab>
                                            <Tabs.Tab
                                                value="proposals"
                                                leftSection={<IconGitPullRequest size={16} stroke={1.6} />}
                                                rightSection={<TabCount value={page.openProposals} accent />}
                                            >
                                                Пропозиції
                                            </Tabs.Tab>
                                        </Tabs.List>

                                        <Tabs.Panel value="attachments" pt="lg">
                                            <PageAttachmentsTab pageId={page.id} canEdit={canEdit} />
                                        </Tabs.Panel>
                                        <Tabs.Panel value="history" pt="lg">
                                            <PageHistoryTab page={page} canEdit={canEdit} onRestored={applyUpdated} />
                                        </Tabs.Panel>
                                        <Tabs.Panel value="proposals" pt="lg">
                                            <PageProposalsTab pageId={page.id} version={page.version} />
                                        </Tabs.Panel>
                                    </Tabs>
                                </section>
                            )}
                        </>
                    )}

                    {page && !isReading && (
                        <PageEditForm
                            key={`${page.id}:${page.version}:${mode}`}
                            page={page}
                            mode={mode}
                            busy={saving}
                            onCancel={() => setMode("view")}
                            onSubmit={mode === "edit" ? saveEdit : submitProposal}
                        />
                    )}
                </div>

                {isReading && page && (
                    <aside className="page-rail" aria-label="Зміст і коментарі">
                        {settings.appearance.showToc && <PageToc headings={headings} />}
                        {commentCount === 0 && !comments.data?.length && !showThread && !commentDraft.text && !commentDraft.sending && !commentAnchor ? (
                            canComment && <button className="thread-open" onClick={focusThread} type="button">
                                <IconMessage size={17} stroke={1.7} /> Додати коментар
                            </button>
                        ) : <CommentsPanel
                            pageId={page.id}
                            canComment={canComment}
                            canModerate={canEdit}
                            canRemoveAny={isPageAdmin}
                            comments={comments}
                            draft={commentDraft}
                            onDraftChange={setCommentDraft}
                            cardDrafts={cardDrafts}
                            onCardDraftsChange={setCardDrafts}
                            total={commentCount}
                            composerRef={railComposerRef}
                            className="page-rail-comments"
                            article={bodyEl}
                            anchor={commentAnchor}
                            onAnchorChange={setCommentAnchor}
                            onShowAnchor={showAnchorInText}
                            linkedId={linkedComment}
                        />}
                        <button
                            type="button"
                            className="page-rail-top"
                            onClick={() => {
                                const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
                                window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
                            }}
                        >
                            <IconArrowUp size={14} stroke={1.8} aria-hidden />
                            Нагору
                        </button>
                    </aside>
                )}
            </div>

            {page && (
                <Drawer
                    opened={commentsOpened}
                    onClose={commentsHandlers.close}
                    position="right"
                    size={420}
                    title={`Коментарі · ${commentCount ?? 0}`}
                    className="comments-drawer"
                    transitionProps={{ duration: reduceMotion ? 0 : 200 }}
                >
                    <CommentsPanel
                        pageId={page.id}
                        canComment={canComment}
                        canModerate={canEdit}
                        canRemoveAny={isPageAdmin}
                        comments={comments}
                        draft={commentDraft}
                        onDraftChange={setCommentDraft}
                        cardDrafts={cardDrafts}
                        onCardDraftsChange={setCardDrafts}
                        total={commentCount}
                        showHeading={false}
                        composerRef={drawerComposerRef}
                        article={bodyEl}
                        anchor={commentAnchor}
                        onAnchorChange={setCommentAnchor}
                        onShowAnchor={showAnchorInText}
                        linkedId={linkedComment}
                    />
                </Drawer>
            )}

            {page && <CopyPageModal opened={copyOpened} onClose={copyHandlers.close} page={page} />}
            {page && managesTemplates && <SaveTemplateModal opened={templateOpened} onClose={templateHandlers.close} page={page} />}

            {page && canEdit && (
                <>
                    <CreatePageModal
                        opened={createOpened}
                        onClose={createHandlers.close}
                        spaceId={page.spaceId}
                        parentId={page.id}
                    />
                    <MovePageModal opened={moveOpened} onClose={moveHandlers.close} page={page} onMoved={applyUpdated} />
                    <DiagramPickerModal
                        spaceId={page.spaceId}
                        opened={pickerOpened}
                        onClose={pickerHandlers.close}
                        diagrams={diagrams.data}
                        loading={diagrams.loading}
                        error={diagrams.error}
                        busy={mutating}
                        onPick={(diagram) => void insertDiagram(diagram)}
                    />
                    <PageSettingsDrawer
                        opened={settingsOpened}
                        onClose={settingsHandlers.close}
                        page={page}
                        onSaved={applyUpdated}
                        onConflictReload={reloadPage}
                    />
                </>
            )}

            {page && isPageAdmin && (
                <>
                    <PermissionsDrawer
                        opened={permsOpened}
                        onClose={permsHandlers.close}
                        resourceType="page"
                        resourceId={page.id}
                        title={page.title}
                    />
                    <ConfirmModal
                        opened={deleteOpened}
                        title="Видалити сторінку?"
                        message="Сторінка з усіма підсторінками потрапить у кошик простору. Повернути її зможе адміністратор простору."
                        confirmLabel="Видалити"
                        loading={deleting}
                        onConfirm={() => void remove()}
                        onClose={deleteHandlers.close}
                    />
                </>
            )}
        </AppPage>
    );
}

/**
 * The page body in view mode. Memoized: every keystroke in a comment re-renders the page screen, and the editor should
 * not follow each one.
 */
const ReadingBody = memo(function ReadingBody({ page, diagrams }: { page: PageDto; diagrams: DiagramDto[] | undefined }) {
    return (
        <RichEditor
            key={`${page.id}:${page.version}:view`}
            markdown={page.contentMd}
            editable={false}
            omitLeadingTitle={page.title}
            diagrams={diagrams}
        />
    );
});

/** Quiet count next to a tab label; hidden when there is nothing to count. */
function TabCount({ value, accent = false }: { value: number | undefined; accent?: boolean }) {
    if (!value) return null;
    return <span className={`tab-count${accent ? " is-accent" : ""}`}>{value > 99 ? "99+" : value}</span>;
}

/** Title and ancestors of a page from the sidebar's tree cache; null when the page is not in it. */
function cachedHeader(cache: TreeCache, pageId: string): HeaderInfo | null {
    const byId = new Map(cache.nodes.map((node) => [node.id, node]));
    const node = byId.get(pageId);
    if (!node) return null;

    const ancestors: HeaderInfo["ancestors"] = [];
    let parent = node.parentId ? byId.get(node.parentId) : undefined;
    while (parent && ancestors.length < cache.nodes.length) {
        ancestors.unshift({ id: parent.id, title: parent.title });
        parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    return { title: node.title, ancestors };
}

/** The space crumb while loading, only when the cached tree belongs to the space the user is in. */
function cachedSpaceCrumb(cache: TreeCache | null, space: SpaceDto | null): SpaceCrumb | null {
    if (!cache || !space || space.id !== cache.spaceId) return null;
    return { key: space.key, name: space.name, icon: space.icon };
}
