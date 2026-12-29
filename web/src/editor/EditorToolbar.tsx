/*
 * Sticky formatting toolbar of the page editor: always visible above the document, not only on selection.
 * It offers what the stored Markdown can hold: block type, bold, italic, underline, strikethrough, inline code, colours,
 * links, undo, redo and the insert menu. Alignment is left out because Markdown does not keep it.
 */
import { useRef, useEffect, useState, type ReactNode } from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import { useEditorState } from "@blocknote/react";
import {
    ActionIcon,
    Button,
    Divider,
    Group,
    Menu,
    Popover,
    Select,
    Stack,
    Text,
    TextInput,
    Tooltip,
} from "@mantine/core";
import {
    IconArrowBackUp,
    IconArrowForwardUp,
    IconArrowsMaximize,
    IconArrowsMinimize,
    IconBold,
    IconChevronLeft,
    IconChevronRight,
    IconCode,
    IconFocus2,
    IconItalic,
    IconKeyboard,
    IconLink,
    IconLinkOff,
    IconPlus,
    IconSchema,
    IconStrikethrough,
    IconUnderline,
} from "@tabler/icons-react";
import { insertKind, type InsertKind } from "./blockInsert";
import { ColorMenu, type ColorStyle } from "./ColorMenu";
import { insertDictatedText, VoiceButton } from "../voice";
import { GoogleInsertMenuItems } from "../google/GoogleImportAction";

type AnyEditor = BlockNoteEditor<any, any, any>;

const BLOCK_OPTIONS = [
    { value: "paragraph", label: "Текст" },
    { value: "heading1", label: "Заголовок 1" },
    { value: "heading2", label: "Заголовок 2" },
    { value: "heading3", label: "Заголовок 3" },
    { value: "bulletListItem", label: "Список" },
    { value: "numberedListItem", label: "Нумерований список" },
    { value: "checkListItem", label: "Чек-лист" },
    { value: "quote", label: "Цитата" },
    { value: "codeBlock", label: "Код" },
    { value: "toggleListItem", label: "Згортка" },
];

/** Block types that the type select may change; blocks of the wiki (chart, kpi, diagram...) keep their own type. */
const TEXT_TYPES = new Set(["paragraph", "heading", "bulletListItem", "numberedListItem", "checkListItem", "quote", "codeBlock", "toggleListItem"]);

const MARKS = [
    { style: "bold", label: "Жирний (Ctrl+B)", Icon: IconBold },
    { style: "italic", label: "Курсив (Ctrl+I)", Icon: IconItalic },
    { style: "underline", label: "Підкреслення (Ctrl+U)", Icon: IconUnderline },
    { style: "strike", label: "Перекреслення (Ctrl+Shift+S)", Icon: IconStrikethrough },
    { style: "code", label: "Код у рядку (Ctrl+E)", Icon: IconCode },
] as const;

const INSERTS: { kind: InsertKind; label: string; icon: ReactNode }[] = [
    { kind: "table", label: "Таблиця", icon: <IconPlus size={16} /> },
    { kind: "image", label: "Зображення", icon: <IconPlus size={16} /> },
    { kind: "file", label: "Файл", icon: <IconPlus size={16} /> },
    { kind: "chart", label: "Графік", icon: <IconPlus size={16} /> },
    { kind: "kpi", label: "Ключові показники", icon: <IconPlus size={16} /> },
    { kind: "mermaid", label: "Діаграма", icon: <IconPlus size={16} /> },
    { kind: "math", label: "Формула", icon: <IconPlus size={16} /> },
    { kind: "callout", label: "Виноска", icon: <IconPlus size={16} /> },
    { kind: "collapsible", label: "Згортка", icon: <IconPlus size={16} /> },
    { kind: "divider", label: "Роздільник", icon: <IconPlus size={16} /> },
    { kind: "studio", label: "Схема зі Студії", icon: <IconSchema size={16} /> },
];

interface ToolbarSnapshot {
    blockType: string;
    level: number;
    active: Record<string, boolean>;
    colors: Record<ColorStyle, string>;
    linkUrl: string | null;
}

/** Reads what the toolbar shows. Guarded: the cursor or the selection may not exist yet. */
function readSnapshot(editor: AnyEditor): ToolbarSnapshot {
    let blockType = "";
    let level = 0;
    try {
        const block = editor.getTextCursorPosition().block as { type: string; props?: { level?: number } };
        blockType = block.type;
        level = block.props?.level ?? 0;
    } catch {
        // No cursor yet: the select shows its placeholder.
    }
    let linkUrl: string | null = null;
    try {
        linkUrl = editor.getSelectedLinkUrl() ?? null;
    } catch {
        linkUrl = null;
    }
    const styles = editor.getActiveStyles() as Record<string, boolean | string | undefined>;
    return {
        blockType,
        level,
        active: { bold: !!styles.bold, italic: !!styles.italic, underline: !!styles.underline, strike: !!styles.strike, code: !!styles.code },
        colors: { textColor: String(styles.textColor || "default"), backgroundColor: String(styles.backgroundColor || "default") },
        linkUrl,
    };
}

function optionFor(snapshot: ToolbarSnapshot): string | null {
    if (snapshot.blockType === "heading") return `heading${snapshot.level}`;
    return BLOCK_OPTIONS.some((option) => option.value === snapshot.blockType) ? snapshot.blockType : null;
}

/** Only web links, mail links and paths of this site are accepted; a bare domain gets https. */
export function safeHref(input: string): string | null {
    const value = input.trim();
    if (!value) return null;
    if (/^(https?:\/\/\S+|mailto:\S+|\/\S*|#\S*)$/i.test(value)) return value;
    if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(value)) return `https://${value}`;
    return null;
}

export interface EditorToolbarProps {
    editor: AnyEditor;
    /** The AI menu of the page, rendered at the end of the toolbar. */
    aiSlot?: ReactNode;
    /** Page title: context for dictation, so the recognizer spells the page's names right. */
    pageTitle?: string;
    /** The page being edited: Google imports copy their pictures to it. */
    pageId?: string;
    focusMode: boolean;
    onToggleFocus: () => void;
    fullscreen: boolean;
    onToggleFullscreen: () => void;
    onInsertStudio: () => void;
    onShowShortcuts: () => void;
}

export function EditorToolbar({
    editor,
    aiSlot,
    pageTitle,
    pageId,
    focusMode,
    onToggleFocus,
    fullscreen,
    onToggleFullscreen,
    onInsertStudio,
    onShowShortcuts,
}: EditorToolbarProps) {
    const snapshot = useEditorState({ editor, selector: ({ editor: current }) => readSnapshot(current) });
    const [linkDraft, setLinkDraft] = useState("");
    const [linkOpened, setLinkOpened] = useState(false);
    const [linkError, setLinkError] = useState<string | null>(null);

    const applyBlockType = (value: string | null) => {
        if (!value) return;
        const cursor = editor.getTextCursorPosition().block;
        const selected = editor.getSelection()?.blocks ?? [cursor];
        for (const block of selected) {
            if (!TEXT_TYPES.has(block.type)) continue;
            if (value.startsWith("heading")) {
                editor.updateBlock(block.id, { type: "heading", props: { level: Number(value.slice("heading".length)) as 1 | 2 | 3 } });
            } else {
                editor.updateBlock(block.id, { type: value as "paragraph" });
            }
        }
        editor.focus();
    };

    const toggleMark = (style: (typeof MARKS)[number]["style"]) => {
        editor.toggleStyles({ [style]: true });
        editor.focus();
    };

    const openLink = (opened: boolean) => {
        if (opened) {
            setLinkDraft(snapshot.linkUrl ?? "");
            setLinkError(null);
        }
        setLinkOpened(opened);
    };

    const saveLink = () => {
        const href = safeHref(linkDraft);
        if (!href) {
            setLinkError("Введіть адресу сторінки, наприклад example.com або https://…");
            return;
        }
        editor.createLink(href);
        setLinkOpened(false);
        editor.focus();
    };

    const removeLink = () => {
        editor.deleteLink();
        setLinkOpened(false);
        editor.focus();
    };

    const runInsert = (kind: InsertKind) => {
        if (kind === "studio") onInsertStudio();
        else {
            insertKind(editor, kind);
            editor.focus();
        }
    };

    const strip = useRef<HTMLDivElement>(null);
    const [direction, setDirection] = useState<"next" | "start" | null>(null);
    useEffect(() => {
        const row = strip.current;
        if (!row) return;
        const measure = () => {
            const end = row.scrollWidth - row.clientWidth;
            setDirection(end < 2 ? null : row.scrollLeft >= end - 2 ? "start" : "next");
        };
        const observer = new ResizeObserver(measure);
        observer.observe(row);
        for (const item of row.children) observer.observe(item);
        row.addEventListener("scroll", measure, { passive: true });
        return () => {
            observer.disconnect();
            row.removeEventListener("scroll", measure);
        };
    }, [aiSlot]);
    return (
        <div className="editor-toolbar" role="toolbar" aria-label="Панель форматування">
            <div ref={strip} className="editor-toolbar-scroll">
                <Select
                    aria-label="Тип блоку"
                    size="xs"
                    w={148}
                    placeholder="Блок"
                    allowDeselect={false}
                    data={BLOCK_OPTIONS}
                    value={optionFor(snapshot)}
                    onChange={applyBlockType}
                    comboboxProps={{ withinPortal: true, shadow: "md" }}
                    className="editor-toolbar-select"
                />

                <Divider orientation="vertical" className="editor-toolbar-divider" />

                <Group gap={2} wrap="nowrap">
                    {MARKS.map(({ style, label, Icon }) => (
                        <Tooltip key={style} label={label}>
                            <ActionIcon
                                variant={snapshot.active[style] ? "light" : "subtle"}
                                color={snapshot.active[style] ? "brand" : "gray"}
                                size={30}
                                aria-label={label}
                                aria-pressed={snapshot.active[style]}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => toggleMark(style)}
                            >
                                <Icon size={16} stroke={1.8} />
                            </ActionIcon>
                        </Tooltip>
                    ))}

                    <ColorMenu editor={editor} active={snapshot.colors} />

                    <Popover opened={linkOpened} onChange={openLink} position="bottom-start" withArrow shadow="md" width={300} trapFocus>
                        <Popover.Target>
                            <Tooltip label="Посилання">
                                <ActionIcon
                                    variant={snapshot.linkUrl ? "light" : "subtle"}
                                    color={snapshot.linkUrl ? "brand" : "gray"}
                                    size={30}
                                    aria-label="Посилання"
                                    aria-pressed={!!snapshot.linkUrl}
                                    onMouseDown={(event) => event.preventDefault()}
                                    onClick={() => openLink(!linkOpened)}
                                >
                                    <IconLink size={16} stroke={1.8} />
                                </ActionIcon>
                            </Tooltip>
                        </Popover.Target>
                        <Popover.Dropdown>
                            <Stack gap={8}>
                                <TextInput
                                    label="Адреса"
                                    placeholder="https://example.com"
                                    value={linkDraft}
                                    error={linkError}
                                    onChange={(event) => setLinkDraft(event.currentTarget.value)}
                                    onKeyDown={(event) => {
                                        if (event.key === "Enter") {
                                            event.preventDefault();
                                            saveLink();
                                        }
                                    }}
                                    data-autofocus
                                />
                                <Group justify="space-between" gap={8}>
                                    {snapshot.linkUrl ? (
                                        <Button variant="subtle" color="red" size="xs" leftSection={<IconLinkOff size={14} />} onClick={removeLink}>
                                            Прибрати
                                        </Button>
                                    ) : (
                                        <span />
                                    )}
                                    <Button size="xs" onClick={saveLink}>
                                        Зберегти посилання
                                    </Button>
                                </Group>
                            </Stack>
                        </Popover.Dropdown>
                    </Popover>
                </Group>

                <Divider orientation="vertical" className="editor-toolbar-divider" />

                <Group gap={2} wrap="nowrap">
                    <Tooltip label="Скасувати (Ctrl+Z)">
                        <ActionIcon variant="subtle" color="gray" size={30} aria-label="Скасувати" onMouseDown={(event) => event.preventDefault()} onClick={() => editor.undo()}>
                            <IconArrowBackUp size={16} stroke={1.8} />
                        </ActionIcon>
                    </Tooltip>
                    <Tooltip label="Повторити (Ctrl+Shift+Z)">
                        <ActionIcon variant="subtle" color="gray" size={30} aria-label="Повторити" onMouseDown={(event) => event.preventDefault()} onClick={() => editor.redo()}>
                            <IconArrowForwardUp size={16} stroke={1.8} />
                        </ActionIcon>
                    </Tooltip>
                </Group>

                <Divider orientation="vertical" className="editor-toolbar-divider" />

                <Menu position="bottom-start" shadow="md" width={240} withinPortal>
                    <Menu.Target>
                        <Button variant="default" size="xs" leftSection={<IconPlus size={14} />} aria-label="Вставити блок">
                            Вставити
                        </Button>
                    </Menu.Target>
                    <Menu.Dropdown>
                        <Text size="xs" c="var(--app-text-faint)" px={10} py={4}>
                            Блоки
                        </Text>
                        {INSERTS.map((item) => (
                            <Menu.Item key={item.kind} leftSection={item.icon} onClick={() => runInsert(item.kind)}>
                                {item.label}
                            </Menu.Item>
                        ))}
                        <GoogleInsertMenuItems editor={editor} pageId={pageId} />
                    </Menu.Dropdown>
                </Menu>

                <VoiceButton size={30} context={pageTitle} onText={(text, meta) => insertDictatedText(editor, text, meta.polished)} />

                {aiSlot && <div className="editor-toolbar-ai">{aiSlot}</div>}

                <div className="editor-toolbar-end">
                    <Tooltip label={focusMode ? "Вийти з режиму фокусу (Esc)" : "Режим фокусу"}>
                        <ActionIcon
                            variant={focusMode ? "light" : "subtle"}
                            color={focusMode ? "brand" : "gray"}
                            size={30}
                            aria-label="Режим фокусу"
                            aria-pressed={focusMode}
                            onClick={onToggleFocus}
                        >
                            <IconFocus2 size={16} stroke={1.8} />
                        </ActionIcon>
                    </Tooltip>
                    <Tooltip label={fullscreen ? "Вийти з повного екрана" : "На весь екран"}>
                        <ActionIcon
                            variant="subtle"
                            color="gray"
                            size={30}
                            aria-label={fullscreen ? "Вийти з повного екрана" : "На весь екран"}
                            aria-pressed={fullscreen}
                            onClick={onToggleFullscreen}
                        >
                            {fullscreen ? <IconArrowsMinimize size={16} stroke={1.8} /> : <IconArrowsMaximize size={16} stroke={1.8} />}
                        </ActionIcon>
                    </Tooltip>
                    <Tooltip label="Гарячі клавіші (Ctrl+/)">
                        <ActionIcon variant="subtle" color="gray" size={30} aria-label="Гарячі клавіші" onClick={onShowShortcuts}>
                            <IconKeyboard size={16} stroke={1.8} />
                        </ActionIcon>
                    </Tooltip>
                </div>
            </div>
            {direction && (
                <ActionIcon
                    variant="light"
                    size={32}
                    aria-label={direction === "next" ? "Більше інструментів" : "На початок панелі"}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                        const row = strip.current;
                        if (row) row.scrollTo({
                            left: direction === "start" ? 0 : row.scrollLeft + Math.max(40, row.clientWidth - 44),
                            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
                        });
                    }}
                >
                    {direction === "next" ? <IconChevronRight size={17} /> : <IconChevronLeft size={17} />}
                </ActionIcon>
            )}
        </div>
    );
}
