import { useCallback, useLayoutEffect, useEffect, useImperativeHandle, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject, type Ref } from "react";
import { filterSuggestionItems, type BlockNoteEditor } from "@blocknote/core";
import type { SuggestionMenuOptions } from "@blocknote/core/extensions";
import { syntaxHighlighter } from "@blocknote/code-block";
import { createPortal } from "react-dom";
import { Modal, useComputedColorScheme } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { SideMenuController, SuggestionMenuController, useCreateBlockNote, useEditorChange, type FloatingUIOptions } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import { en, uk } from "@blocknote/core/locales";
// The editor's stylesheet ships with this chunk, not the entry. It stays ahead of the BlockNote styles below: within a chunk,
// import order is cascade order, and the editor rules have always come before BlockNote's stylesheet.
import "../styles/editor.css";
// Only BlockNote's own styles: "@blocknote/mantine/style.css" also bundles a second copy of Mantine's base CSS, which,
// loaded lazily with the editor, overrode the app's component styles (search box, sidebar) after opening a page.
import "@blocknote/react/style.css";
import "@blocknote/mantine/blocknoteStyles.css";
import { api, type DiagramDto } from "../api";
import { hasUnrepresentableNesting } from "../blockFlatten";
import { diagramHref, escapeLinkLabel, studioDiagramId } from "../diagrams";
import { loadPeople, matchPeople, mentionedPerson, personHref } from "../mentions";
import { notifyError } from "../notify";
import { AiWriteMenu } from "../ai";
import { useAiFeature } from "../settings/SettingsProvider";
import { useAsync } from "../hooks";
import { DiagramEmbedCard } from "./DiagramEmbedCard";
import { DiagramPickerModal } from "./DiagramPickerModal";
import { editorSchema } from "../editor/schema";
import { fromMarkdown, toMarkdown } from "../editor/markdown";
import { renameLeadingTitle, restoreLeadingTitle, splitLeadingTitle, type CoreBlock } from "../editor/markdown-core";
import { buildSlashItems } from "../editor/blockInsert";
import { EditorToolbar } from "../editor/EditorToolbar";
import { EditorStatusBar } from "../editor/EditorStatusBar";
import { ShortcutsModal } from "../editor/ShortcutsModal";
import { documentStats, sameStats, type DocumentStats } from "../editor/textStats";
import { debouncedCall } from "../editor/debouncedCall";
import { useAuth } from "./AuthContext";
import { writeDraft } from "../editor/drafts";
import { ReadModeEnhancements } from "../editor/readmode/ReadModeEnhancements";
import { singleParagraphCells } from "../editor/mergedCells";
import { createPasteHandler, type TablePasteOffer } from "../editor/paste/handler";
import { TablePasteChartPrompt } from "../editor/paste/TablePasteChartPrompt";

/** A click on a link while editing opens it in a new tab; a mention leads nowhere. */
function openLink(event: MouseEvent): void {
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    if (link && !mentionedPerson(link.getAttribute("href"))) window.open(link.href, link.target);
}

/** "@" starts a mention at the start of a text and after a space or bracket, not inside an email address. */
function startsMention({ selection: { $from } }: Parameters<NonNullable<SuggestionMenuOptions["shouldOpen"]>>[0]): boolean {
    return !$from.parent.type.spec.code && /(?:^|[\s(])$/.test($from.parent.textBetween(0, $from.parentOffset));
}

export interface RichEditorHandle {
    /** Serializes the current document to Markdown (lossy for unsupported blocks). */
    getMarkdown: () => string;
}

export interface BlockEditorProps {
    /** Context for AI writing actions in edit mode. */
    pageTitle?: string;
    /** Markdown to load. Changing it replaces the document; use a React `key` to force a reload. */
    markdown: string;
    editable: boolean;
    /**
     * Page that receives files dropped or pasted into the editor. Without it (a page not saved yet)
     * uploads are switched off: BlockNote then ignores files instead of inserting them inline.
     */
    pageId?: string;
    /**
     * Whether files may be uploaded to `pageId`. The server accepts uploads only from users who can edit the page, so a
     * proposal turns this off. Defaults to true.
     */
    allowUploads?: boolean;
    /** Called once the Markdown has been loaded into the editor, so the Markdown handle reflects the document. */
    onReady?: () => void;
    onDraftStatus?: (state: "typing" | "saved" | "failed") => void;
    /** Space of the page: the picker of "Студія схем" lists its diagrams. */
    spaceId?: string;
    /** Version the local draft is stored against. Undefined: no draft is saved. */
    baseVersion?: number;
    submittingRef?: RefObject<boolean>;
    draftSession?: string;
    locked?: boolean;
    /**
     * The page title. A leading level-1 heading with this text is not shown, because the page header (reading) or the
     * title field (editing) already shows it. It is put back in front of the Markdown on save, so the stored content
     * keeps it.
     */
    omitLeadingTitle?: string;
    /** Read-only only: diagrams of the space, used to name the cards of links to the studio. */
    diagrams?: DiagramDto[];
    ref?: Ref<RichEditorHandle>;
}

/** Autosave of the local draft: how often the editor checks for changes. */
const DRAFT_INTERVAL_MS = 5000;
/** The word and character counts follow typing after this pause, so a long page is not counted on every keystroke. */
const STATS_DELAY_MS = 300;

/** BlockNote editor that reads and writes Markdown. Loaded lazily through RichEditor.tsx. */
export function BlockEditor({
    markdown,
    editable,
    pageId,
    allowUploads = true,
    onReady,
    onDraftStatus,
    spaceId,
    baseVersion,
    submittingRef,
    draftSession,
    locked = false,
    omitLeadingTitle,
    diagrams,
    pageTitle,
    ref,
}: BlockEditorProps) {
    // The page that takes uploads, if any. Drafts still use `pageId`, so a proposal keeps its draft without uploads.
    const uploadPageId = allowUploads ? pageId : undefined;
    // A pasted table that can become a chart is offered in a small prompt (see TablePasteChartPrompt).
    const [tablePaste, setTablePaste] = useState<TablePasteOffer | null>(null);
    const editor = useCreateBlockNote(
        {
            schema: editorSchema,
            dictionary: document.documentElement.lang === "en" ? en : uk,
            uploadFile: uploadPageId ? (file: File) => uploadToPage(uploadPageId, file) : undefined,
            // Code highlighting (Shiki, loaded on first use). Light and dark themes follow the colour scheme in CSS.
            extensions: [syntaxHighlighter, singleParagraphCells],
            // Merged and filled cells, in the menus of the table: the stored HTML form of a table holds both.
            tables: { splitCells: true, cellBackgroundColor: true },
            links: { onClick: openLink },
            // Paste of Google Docs, Sheets, Word, Excel and LibreOffice content, and of tab-separated text (see editor/paste).
            pasteHandler: createPasteHandler({ pageId: uploadPageId, onTable: setTablePaste }),
        },
        [uploadPageId],
    );
    const scheme = useComputedColorScheme("light");
    const aiEditor = useAiFeature("featureEditor");
    // Drafts belong to the signed-in account: another account on this browser never sees them.
    const userId = useAuth().me?.id;
    const rootRef = useRef<HTMLDivElement>(null);
    const embeds = useStudioEmbeds(rootRef, !editable);
    const diagramById = useMemo(() => new Map((diagrams ?? []).map((diagram) => [diagram.id, diagram])), [diagrams]);

    const [stats, setStats] = useState<DocumentStats>({ words: 0, characters: 0, readingMinutes: 0 });
    const [savedAt, setSavedAt] = useState<Date | null>(null);
    /** The browser refused the last draft write: the status line says so until a write succeeds. */
    const [draftFailed, setDraftFailed] = useState(false);
    const [focusMode, setFocusMode] = useState(false);
    const [fullscreen, setFullscreen] = useState(false);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [studioOpen, setStudioOpen] = useState(false);
    const [lightbox, setLightbox] = useState<LightboxImage | null>(null);
    const studio = useAsync(studioOpen && spaceId ? () => api.listDiagrams(spaceId) : null, [studioOpen, spaceId]);

    // Title and last saved snapshot, read by the autosave timer without re-creating it.
    const titleRef = useRef(pageTitle);
    titleRef.current = pageTitle;
    const savedSnapshotRef = useRef<string | null>(null);
    const loadingRef = useRef(false);
    // Set by every change of the document or the title. The autosave timer serialises the page only while it is set.
    const dirtyRef = useRef(false);
    // The leading heading that repeats the page title: kept out of the document, and put back on every serialisation.
    const leadingTitleRef = useRef<CoreBlock | null>(null);
    // The title the heading was split off for. When the title field has changed since, the heading is put back renamed.
    const leadingTitleOfRef = useRef<string | undefined>(undefined);

    /** The leading heading to put back in front of the document: renamed to the title field when the title was changed. */
    const leadingHeading = useCallback(() => renameLeadingTitle(leadingTitleRef.current, leadingTitleOfRef.current, titleRef.current), []);

    /** Markdown of the page: the document with the leading title heading restored in front of it. */
    const serialize = useCallback(
        () => toMarkdown(editor, restoreLeadingTitle(editor.document as CoreBlock[], leadingHeading())),
        [editor, leadingHeading],
    );

    useEffect(() => {
        const parsed = (markdown.trim() ? fromMarkdown(editor, markdown) : []) as unknown as CoreBlock[];
        const split = splitLeadingTitle(parsed, omitLeadingTitle);
        leadingTitleRef.current = split.heading;
        leadingTitleOfRef.current = omitLeadingTitle;
        const visible = split.blocks.length > 0 ? split.blocks : [{ type: "paragraph", content: [] }];
        loadingRef.current = true;
        editor.replaceBlocks(editor.document, visible as unknown as Parameters<typeof editor.replaceBlocks>[1]);
        loadingRef.current = false;
        setStats(documentStats(editor.document));
        if (editable) savedSnapshotRef.current = snapshotKey(titleRef.current, serialize());
    }, [editor, markdown, omitLeadingTitle, editable, serialize]);

    // Declared after the load above, so it runs once the first document is in the editor.
    useEffect(() => {
        onReady?.();
    }, [editor, onReady]);

    // Counts follow typing after a pause (STATS_DELAY_MS), not on every keystroke: a long page is converted once per pause.
    const recount = useMemo(
        () =>
            debouncedCall(() => {
                const next = documentStats(editor.document);
                setStats((previous) => (sameStats(previous, next) ? previous : next));
            }, STATS_DELAY_MS),
        [editor],
    );
    useEffect(() => () => recount.cancel(), [recount]);

    useEditorChange(() => {
        if (loadingRef.current) return;
        dirtyRef.current = true;
        onDraftStatus?.("typing");
        recount.call();
    }, editor);

    // A title change is a change for the draft too: the draft holds the title as well as the Markdown.
    useEffect(() => {
        dirtyRef.current = true;
    }, [pageTitle]);

    // Під час зміни маршруту редактор ще доступний у фазі layout. Збережену сторінку не відновлюємо як чернетку.
    const flushOnExit = useRef<(() => void) | null>(null);
    useLayoutEffect(() => () => {
        if (!submittingRef?.current) flushOnExit.current?.();
    }, [submittingRef]);

    useEffect(() => {
        if (!editable || !pageId || !userId || baseVersion === undefined) return;
        const saveDraft = () => {
            // Nothing changed since the last check: the page is not serialised at all.
            if (!dirtyRef.current || submittingRef?.current) return;
            const markdownNow = serialize();
            const key = snapshotKey(titleRef.current, markdownNow);
            if (key === savedSnapshotRef.current) {
                dirtyRef.current = false;
                return;
            }
            const now = new Date();
            const saved = writeDraft(userId, pageId, {
                title: titleRef.current ?? "",
                markdown: markdownNow,
                savedAt: now.toISOString(),
                baseVersion,
            }, draftSession);
            if (saved) {
                dirtyRef.current = false;
                savedSnapshotRef.current = key;
                setSavedAt(now);
            }
            // A refused write stays pending: the next tick tries again, and the status line says the draft is not kept.
            setDraftFailed(!saved);
            onDraftStatus?.(saved ? "saved" : "failed");
        };
        flushOnExit.current = saveDraft;
        const onHidden = () => { if (document.visibilityState === "hidden") saveDraft(); };
        const timer = window.setInterval(saveDraft, DRAFT_INTERVAL_MS);
        window.addEventListener("pagehide", saveDraft);
        document.addEventListener("visibilitychange", onHidden);
        return () => {
            flushOnExit.current = null;
            window.clearInterval(timer);
            window.removeEventListener("pagehide", saveDraft);
            document.removeEventListener("visibilitychange", onHidden);
        };
    }, [editable, pageId, userId, baseVersion, editor, serialize, onDraftStatus, draftSession, submittingRef]);

    // Focus mode hides the sidebar and the rail through a class on <body>; it is removed when the editor goes away.
    useEffect(() => {
        if (!focusMode) return;
        document.body.classList.add("editor-focus-mode");
        return () => document.body.classList.remove("editor-focus-mode");
    }, [focusMode]);

    useEffect(() => {
        const sync = () => setFullscreen(document.fullscreenElement === rootRef.current);
        document.addEventListener("fullscreenchange", sync);
        return () => document.removeEventListener("fullscreenchange", sync);
    }, []);

    useEffect(() => {
        if (!editable) return;
        const onKey = (event: KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "/") {
                event.preventDefault();
                setShortcutsOpen(true);
            } else if (event.key === "Escape" && focusMode) {
                setFocusMode(false);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [editable, focusMode]);

    const toggleFullscreen = useCallback(async () => {
        try {
            if (document.fullscreenElement) await document.exitFullscreen();
            else await rootRef.current?.requestFullscreen();
        } catch (error) {
            notifyError(error, "Повноекранний режим недоступний");
        }
    }, []);

    const slashItems = useMemo(
        () => (editable ? buildSlashItems(editor, { openStudioPicker: () => setStudioOpen(true) }) : []),
        [editor, editable],
    );
    const getSlashItems = useCallback(async (query: string) => filterSuggestionItems(slashItems, query), [slashItems]);

    const getPeople = useCallback(
        async (query: string) =>
            matchPeople(await loadPeople().catch(() => []), query).map(({ id, name }) => ({
                title: name,
                onItemClick: () => editor.insertInlineContent([{ type: "link", href: personHref(id), content: `@${name}` }, " "]),
            })),
        [editor],
    );

    const pickDiagram = (diagram: DiagramDto) => {
        const [paragraph] = fromMarkdown(editor, `[Схема: ${escapeLinkLabel(diagram.name)}](${diagramHref(diagram.id)})`);
        const cursor = cursorBlock(editor);
        if (cursor) editor.insertBlocks([paragraph], cursor, "after");
        else editor.insertBlocks([paragraph], editor.document[editor.document.length - 1], "after");
        setStudioOpen(false);
    };

    useImperativeHandle(
        ref,
        () => ({
            getMarkdown: () => {
                const blocks = restoreLeadingTitle(editor.document as CoreBlock[], leadingHeading());
                if (hasUnrepresentableNesting(blocks)) notifyNestingFlattened();
                return toMarkdown(editor, blocks);
            },
        }),
        [editor, leadingHeading],
    );

    /** Read mode: a click on an image opens it full size. Edit mode keeps the click for selecting the image. */
    const openImage = (event: ReactMouseEvent<HTMLDivElement>) => {
        if (editable) return;
        const target = event.target;
        if (!(target instanceof HTMLImageElement) || !target.classList.contains("bn-visual-media")) return;
        const caption = target.closest("figure")?.querySelector("figcaption")?.textContent ?? "";
        setLightbox({ src: target.currentSrc || target.src, alt: target.alt, caption });
    };

    const aiSlot = editable && aiEditor ? <AiWriteMenu editor={editor} pageTitle={pageTitle} /> : undefined;

    return (
        <div
            ref={rootRef}
            className={`editor-root ${editable ? "is-editing" : "is-reading"}${fullscreen ? " is-fullscreen" : ""}`}
            onClick={openImage}
        >
            {editable && (
                <div className="editor-toolbar-sticky">
                    <EditorToolbar
                        editor={editor}
                        aiSlot={aiSlot}
                        pageTitle={pageTitle}
                        pageId={pageId}
                        focusMode={focusMode}
                        onToggleFocus={() => setFocusMode((value) => !value)}
                        fullscreen={fullscreen}
                        onToggleFullscreen={() => void toggleFullscreen()}
                        onInsertStudio={() => setStudioOpen(true)}
                        onShowShortcuts={() => setShortcutsOpen(true)}
                    />
                </div>
            )}
            <BlockNoteView editor={editor} editable={editable && !locked} theme={scheme === "dark" ? "dark" : "light"} className="page-bn" slashMenu={false} sideMenu={false}>
                {editable && <SuggestionMenuController triggerCharacter="/" getItems={getSlashItems} />}
                {editable && <SuggestionMenuController triggerCharacter="@" getItems={getPeople} shouldOpen={startsMention} />}
                {editable && <SideMenuController floatingUIOptions={SIDE_MENU_OPTIONS} />}
            </BlockNoteView>
            {editable && <EditorStatusBar stats={stats} savedAt={savedAt} draftFailed={draftFailed} />}
            {editable && <TablePasteChartPrompt editor={editor} offer={tablePaste} onDone={() => setTablePaste(null)} />}
            {embeds.map((embed) =>
                createPortal(
                    <DiagramEmbedCard href={embed.href} linkText={embed.text} diagram={diagramById.get(embed.id)} />,
                    embed.host,
                    embed.key,
                ),
            )}
            <ReadModeEnhancements rootRef={rootRef} enabled={!editable} pageTitle={pageTitle} />
            <LightboxModal image={lightbox} onClose={() => setLightbox(null)} />
            {editable && (
                <>
                    <ShortcutsModal opened={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
                    <DiagramPickerModal
                        spaceId={spaceId}
                        opened={studioOpen}
                        onClose={() => setStudioOpen(false)}
                        diagrams={studio.data}
                        loading={studio.loading}
                        error={studio.error}
                        busy={false}
                        onPick={pickDiagram}
                    />
                </>
            )}
        </div>
    );
}

/** Space between the side menu (the "+" and the drag handle) and the text it belongs to, in px. */
const SIDE_MENU_GAP = 8;
/** Height of the side menu in px (".bn-side-menu" in editor.css). */
const SIDE_MENU_HEIGHT = 30;

/**
 * Vertical position of the side menu inside its block, in px from the top of the block: the menu is centred on the first
 * line of the block. The first line is a text line, the header strip of a code block or a callout, or the top of a card.
 * It is measured from the DOM, so the stylesheet's padding and line heights count without being repeated here.
 */
function sideMenuCross(reference: Element): number {
    const refTop = reference.getBoundingClientRect().top;
    const content = reference.matches(".bn-block-content")
        ? reference
        : (reference.querySelector(":scope > .bn-block > .bn-block-content, :scope > .bn-block-content") ?? reference.querySelector(".bn-block-content"));
    if (!(content instanceof HTMLElement)) return 0;

    const header = content.querySelector<HTMLElement>(".editor-code-head, .editor-callout-head");
    const text = content.querySelector<HTMLElement>(".bn-inline-content");
    let centre: number;
    if (header) {
        const rect = header.getBoundingClientRect();
        centre = rect.top - refTop + rect.height / 2;
    } else if (text) {
        const rect = text.getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(text).lineHeight);
        centre = rect.top - refTop + (Number.isFinite(lineHeight) ? lineHeight : rect.height) / 2;
    } else {
        centre = content.getBoundingClientRect().top - refTop + 18;
    }
    return centre - SIDE_MENU_HEIGHT / 2;
}

/**
 * Placement of the side menu: it sits to the left of the block, SIDE_MENU_GAP away from the text, and follows the first line
 * (see sideMenuCross). A plain floating-ui middleware, so no extra package is needed.
 */
const SIDE_MENU_OPTIONS: Partial<FloatingUIOptions> = {
    useFloatingOptions: {
        middleware: [
            {
                name: "wikirazom-side-menu",
                fn: ({ x, y, elements }: { x: number; y: number; elements: { reference: unknown } }) => ({
                    x: x - SIDE_MENU_GAP,
                    y: elements.reference instanceof Element ? y + sideMenuCross(elements.reference) : y,
                }),
            },
        ],
    },
};

/** Identity of what the draft holds: title and Markdown. */
function snapshotKey(title: string | undefined, markdown: string): string {
    return `${title ?? ""}\u0000${markdown}`;
}

/** The block the cursor is in, or null before the editor has a selection. */
function cursorBlock(editor: BlockNoteEditor<any, any, any>) {
    try {
        return editor.getTextCursorPosition().block;
    } catch {
        return null;
    }
}

interface LightboxImage {
    src: string;
    alt: string;
    caption: string;
}

/** Full-size view of an image in read mode: fits the screen, closes with Esc or a click outside, and shows its caption. */
function LightboxModal({ image, onClose }: { image: LightboxImage | null; onClose: () => void }) {
    return (
        <Modal
            opened={image !== null}
            onClose={onClose}
            size="auto"
            centered
            padding="md"
            withCloseButton
            closeButtonProps={{ "aria-label": "Закрити зображення" }}
            className="editor-lightbox"
        >
            {image && (
                <figure className="editor-lightbox-figure">
                    <img className="editor-lightbox-image" src={image.src} alt={image.alt} />
                    {image.caption && <figcaption className="editor-lightbox-caption">{image.caption}</figcaption>}
                </figure>
            )}
        </Modal>
    );
}

interface StudioEmbed {
    key: number;
    id: string;
    href: string;
    /** Text of the original link. */
    text: string;
    /** Element inside the link's block where the card is rendered. */
    host: HTMLElement;
}

/**
 * Read-only view: every link to a studio diagram gets a card in its block. The link itself is hidden with a CSS class,
 * so the stored Markdown and the editor document stay unchanged. Runs again when BlockNote renders the document.
 */
function useStudioEmbeds(rootRef: RefObject<HTMLDivElement | null>, enabled: boolean): StudioEmbed[] {
    const [embeds, setEmbeds] = useState<StudioEmbed[]>([]);

    useEffect(() => {
        const root = rootRef.current;
        if (!enabled || !root) return;

        const byLink = new Map<HTMLAnchorElement, StudioEmbed>();
        let nextKey = 0;
        let frame = 0;

        const scan = () => {
            frame = 0;
            let changed = false;
            const present = new Set<HTMLAnchorElement>();

            for (const anchor of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
                // The card's own "Відкрити схему" button is a studio link too; it is not a link to embed again.
                if (anchor.closest(".studio-embed-host")) continue;
                const id = studioDiagramId(anchor.getAttribute("href"));
                if (!id) continue;
                present.add(anchor);
                if (byLink.has(anchor)) continue;
                const block = anchor.closest(".bn-block-content") ?? anchor.parentElement;
                if (!block) continue;
                const host = document.createElement("div");
                host.className = "studio-embed-host";
                block.appendChild(host);
                anchor.classList.add("studio-embed-link");
                byLink.set(anchor, { key: ++nextKey, id, href: anchor.getAttribute("href") ?? "", text: (anchor.textContent ?? "").trim(), host });
                changed = true;
            }

            // Links that BlockNote re-rendered or dropped: their cards go too.
            for (const [anchor, embed] of byLink) {
                if (present.has(anchor) && anchor.isConnected) continue;
                embed.host.remove();
                byLink.delete(anchor);
                changed = true;
            }

            if (changed) setEmbeds(Array.from(byLink.values()));
        };

        const schedule = () => {
            if (!frame) frame = requestAnimationFrame(scan);
        };
        const observer = new MutationObserver(schedule);
        observer.observe(root, { childList: true, subtree: true });
        scan();

        return () => {
            observer.disconnect();
            if (frame) cancelAnimationFrame(frame);
            for (const embed of byLink.values()) embed.host.remove();
            setEmbeds([]);
        };
    }, [rootRef, enabled]);

    return embeds;
}

/** Tells the author that nested non-list blocks were moved up one level, because Markdown cannot store them nested. */
function notifyNestingFlattened(): void {
    notifications.show({
        title: "Структуру змінено",
        message: "Вкладені блоки винесено на один рівень: Markdown підтримує вкладеність лише для списків",
        color: "yellow",
        autoClose: 8000,
        closeButtonProps: { "aria-label": "Закрити повідомлення" },
    });
}

/** Uploads a dropped or pasted file to the page and returns the URL that the image or file block keeps. */
async function uploadToPage(pageId: string, file: File): Promise<string> {
    try {
        const attachment = await api.uploadAttachment(pageId, file);
        return attachment.url;
    } catch (error) {
        notifyError(error, "Не вдалося завантажити файл");
        throw error;
    }
}
