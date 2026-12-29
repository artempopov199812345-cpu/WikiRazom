import { useText } from "../settings/SettingsProvider";
import { Fragment, useState, type ReactNode } from "react";
import { ActionIcon, Button, Menu, Modal, Stack, Popover, Tooltip } from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import {
    IconArrowsMaximize,
    IconArrowsMove,
    IconCopy,
    IconDots,
    IconDownload,
    IconEyeCheck,
    IconEyePlus,
    IconGitPullRequest,
    IconHistory,
    IconInfoCircle,
    IconKey,
    IconLink,
    IconListCheck,
    IconMessage,
    IconPaperclip,
    IconPencil,
    IconPlus,
    IconPrinter,
    IconSchema,
    IconSettings,
    IconSparkles,
    IconTemplate,
    IconTextSize,
    IconTrash,
} from "@tabler/icons-react";
import { notifyError } from "../notify";
import { api, type PageDto } from "../api";
import { FavoriteButton } from "./FavoriteButton";
import { PinPageAction } from "./space/PinPageAction";
import { FontSizeControl } from "./page/FontSizeControl";
import { PageInfoModal } from "./page/PageInfo";
import { openAcknowledgementSetup } from "./page/AcknowledgementBar";
import { useWatching } from "./notices/useWatching";

/** Tabs under the article that the top bar can open. Comments live in the rail or the drawer, not in a tab. */
export type PageTabValue = "attachments" | "history";

interface PageActionBarProps {
    pageId: string;
    page: PageDto;
    canEdit: boolean;
    canPropose: boolean;
    isPageAdmin: boolean;
    hasReviewInterval: boolean;
    verifying: boolean;
    /** Open comments of the page; shown as a count in the "Ще" menu. */
    commentsCount?: number;
    onOpenTab: (tab: PageTabValue) => void;
    /** Rail composer on wide screens, drawer below 1200px. */
    onOpenComments: () => void;
    /** Toggles focus mode (the "f" shortcut); the item is hidden below 768px, where focus mode is off. */
    onFocusMode: () => void;
    onCopyLink: () => void;
    onEdit: () => void;
    onPropose: () => void;
    onVerify: () => void;
    onCreateChild: () => void;
    onCopy: () => void;
    /** Present for those who manage the templates of the space. */
    onSaveTemplate?: () => void;
    onMove: () => void;
    onInsertDiagram: () => void;
    onSettings: () => void;
    onExport: () => void;
    onPermissions: () => void;
    onDelete: () => void;
    /** Opens WikiRazom AI for this page; the button is hidden when AI is off. */
    onAi?: () => void;
}

/** Below this width the copy-link icon moves into the "Ще" menu too. */
const COMPACT_QUERY = "(max-width: 640px)";

/**
 * Right side of the page top bar: primary action | star, AI and copy link | "Ще" menu.
 * Controls are 32px tall and 1px dividers separate the groups. Less used things (page info, history, comments,
 * attachments) live in the menu, so the row stays calm on every width.
 */
export function PageActionBar(props: PageActionBarProps) {
    const ui=useText();
    const { pageId, page, canEdit, canPropose, isPageAdmin, hasReviewInterval, verifying, commentsCount } = props;
    const compact = useMediaQuery(COMPACT_QUERY) ?? false;
    // Focus mode is for wide screens only (the sidebar and the rail are the chrome it hides).
    const wide = useMediaQuery("(min-width: 768px)") ?? false;
    // Editing and commenting follow the page by themselves, so the state is asked again after either.
    const watching = useWatching({ type: "page", id: pageId }, `${page.version}:${commentsCount}`);
    const watchLabel = watching.state ? ui("Не стежити", "Stop following") : ui("Стежити", "Follow");
    const WatchIcon = watching.state ? IconEyeCheck : IconEyePlus;
    const [exportOpened,exportHandlers]=useDisclosure(false);
    const [infoOpened, infoHandlers] = useDisclosure(false);
    const [sizeOpened, setSizeOpened] = useState(false);

    async function download(format:"docx"|"md"|"txt"){
        try {
            const {title,contentMd}=await api.exportPage(pageId);
            const blob=format==="docx"?await (await import("../wordExport")).wordExport(title,contentMd):
                new Blob([format==="md"?"# "+title+"\n\n"+contentMd:title+"\n\n"+(document.querySelector<HTMLElement>(".page-body")?.innerText || contentMd)],{type:"text/plain;charset=utf-8"});
            const a=document.createElement("a");
            a.download=title.replace(/[\\/:*?"<>|]/g,"-").slice(0,120)+"."+format;
            a.href=URL.createObjectURL(blob);
            a.click();
            setTimeout(()=>URL.revokeObjectURL(a.href),30000);
        }catch(e){notifyError(e,"Не вдалося експортувати сторінку");}
    }
    const primaryButton = canEdit ? (
        <Button size="sm" leftSection={<IconPencil size={16} />} onClick={props.onEdit}>
            {ui("Редагувати","Edit")}</Button>
    ) : canPropose ? (
        <Button size="sm" leftSection={<IconGitPullRequest size={16} />} onClick={props.onPropose}>
            {ui("Запропонувати зміну","Suggest a change")}</Button>
    ) : null;

    const groups: ReactNode[] = [];
    if (primaryButton) {
        groups.push(<div className="page-actions-group">{primaryButton}</div>);
    }
    groups.push(
        <div className="page-actions-group">
            {!compact && (
                <Popover width={224} position="bottom-end" withArrow shadow="md" trapFocus returnFocus>
                    <Popover.Target>
                        <ActionIcon variant="subtle" color="gray" aria-label={ui("Вигляд тексту","Reading preferences")} title={ui("Вигляд тексту","Reading preferences")}>
                            <IconTextSize size={19} stroke={1.7} />
                        </ActionIcon>
                    </Popover.Target>
                    <Popover.Dropdown>
                        <strong className="reading-label">{ui("Розмір тексту","Text size")}</strong>
                        <FontSizeControl />
                        {wide && <Button fullWidth variant="light" size="xs" mt="xs" leftSection={<IconArrowsMaximize size={15} />} onClick={props.onFocusMode}>
                            {ui("Режим фокусу · F","Focus mode · F")}
                        </Button>}
                    </Popover.Dropdown>
                </Popover>
            )}
            <FavoriteButton pageId={pageId} size="md" />
            {!compact && watching.state !== undefined && (
                <IconAction label={watchLabel} icon={<WatchIcon size={18} stroke={1.6} />} onClick={() => void watching.toggle()} />
            )}
            {props.onAi && (
                <Button
                    size="sm"
                    variant="default"
                    className="page-ai-button"
                    leftSection={
                        <span className="page-ai-tile" aria-hidden>
                            <IconSparkles size={11} stroke={2} />
                        </span>
                    }
                    onClick={props.onAi}
                >
                    AI
                </Button>
            )}
            {wide && !compact && <IconAction label={ui("Вкладення","Attachments")} icon={<IconPaperclip size={18}/>} onClick={()=>props.onOpenTab("attachments")}/>}
            {!compact && <IconAction label={ui("Копіювати посилання","Copy link")} icon={<IconLink size={18} stroke={1.6} />} onClick={props.onCopyLink} />}
        </div>,
    );
    groups.push(
        <Menu key="menu" position="bottom-end" width={248} shadow="md">
            <Menu.Target>
                <ActionIcon size={32} aria-label={ui("Ще дії сторінки","More page actions")}>
                    <IconDots size={18} />
                </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown style={{maxHeight:"min(78dvh, 660px)",overflowY:"auto"}}>
                <Menu.Item leftSection={<IconInfoCircle size={16} />} onClick={infoHandlers.open}>
                    {ui("Про сторінку","About this page")}
                </Menu.Item>
                <Menu.Item leftSection={<IconHistory size={16} />} onClick={() => props.onOpenTab("history")}>
                    {ui("Історія версій","Revision history")}
                </Menu.Item>
                <Menu.Item
                    leftSection={<IconMessage size={16} />}
                    rightSection={commentsCount ? <span className="page-menu-count">{commentsCount}</span> : null}
                    onClick={props.onOpenComments}
                >
                    {ui("Коментарі","Comments")}</Menu.Item>
                <Menu.Item leftSection={<IconPaperclip size={16} />} onClick={() => props.onOpenTab("attachments")}>
                    {ui("Вкладення","Attachments")}</Menu.Item>
                {wide && (
                    <Menu.Item leftSection={<IconArrowsMaximize size={16} />} rightSection={<kbd className="kbd-hint">F</kbd>} onClick={props.onFocusMode}>
                        {ui("Режим фокусу","Focus mode")}</Menu.Item>
                )}
                <Menu.Item leftSection={<IconDownload size={16}/>} onClick={exportHandlers.open}>{ui("Експорт і друк","Export and print")}</Menu.Item>
                {compact && watching.state !== undefined && (
                    <Menu.Item leftSection={<WatchIcon size={16} />} onClick={() => void watching.toggle()}>
                        {watchLabel}
                    </Menu.Item>
                )}
                {compact && (
                    <Menu.Item leftSection={<IconLink size={16} />} onClick={props.onCopyLink}>
                        {ui("Копіювати посилання","Copy link")}</Menu.Item>
                )}
                {compact && (
                    // Stays open so the size steps can be tried in place; the control sits right under the item.
                    <Menu.Item
                        leftSection={<IconTextSize size={16} />}
                        aria-expanded={sizeOpened}
                        closeMenuOnClick={false}
                        onClick={() => setSizeOpened((opened) => !opened)}
                    >
                        {ui("Розмір тексту","Text size")}</Menu.Item>
                )}
                {compact && sizeOpened && <FontSizeControl />}
                <Menu.Divider />
                {canEdit && (
                    <Menu.Item leftSection={<IconPlus size={16} />} onClick={props.onCreateChild}>
                        {ui("Нова підсторінка","New subpage")}</Menu.Item>
                )}
                <Menu.Item leftSection={<IconCopy size={16} />} onClick={props.onCopy}>
                    {ui("Копіювати сторінку","Copy page")}</Menu.Item>
                {props.onSaveTemplate && (
                    <Menu.Item leftSection={<IconTemplate size={16} />} onClick={props.onSaveTemplate}>
                        {ui("Зберегти як шаблон","Save as template")}</Menu.Item>
                )}
                {canEdit && (
                    <Menu.Item leftSection={<IconArrowsMove size={16} />} onClick={props.onMove}>
                        {ui("Перемістити","Move")}</Menu.Item>
                )}
                {canEdit && (
                    <Menu.Item leftSection={<IconSchema size={16} />} onClick={props.onInsertDiagram}>
                        {ui("Вставити схему","Insert diagram")}</Menu.Item>
                )}
                {canEdit && (
                    <Menu.Item leftSection={<IconSettings size={16} />} onClick={props.onSettings}>
                        {ui("Налаштування","Settings")}</Menu.Item>
                )}
                {canEdit && (
                    <Menu.Item leftSection={<IconListCheck size={16} />} onClick={() => openAcknowledgementSetup(pageId)}>
                        {ui("Ознайомлення","Acknowledgement")}</Menu.Item>
                )}
                <PinPageAction pageId={pageId} spaceId={page.spaceId} />
                {isPageAdmin && (
                    <Menu.Item leftSection={<IconKey size={16} />} onClick={props.onPermissions}>
                        {ui("Права","Permissions")}</Menu.Item>
                )}
                {isPageAdmin && <Menu.Divider />}
                {isPageAdmin && (
                    <Menu.Item color="red" leftSection={<IconTrash size={16} />} onClick={props.onDelete}>
                        {ui("Видалити","Delete")}</Menu.Item>
                )}
            </Menu.Dropdown>
        </Menu>,
    );

    return (
        <>
            <div className="page-actions">
                {groups.map((group, index) => (
                    <Fragment key={index}>
                        {index > 0 && <span className="page-actions-divider" aria-hidden />}
                        {group}
                    </Fragment>
                ))}
            </div>
            <Modal opened={exportOpened} onClose={exportHandlers.close} title={ui("Експорт і друк","Export and print")} centered size="sm">
                <Stack gap="xs">
                    <Button variant="light" leftSection={<IconPrinter size={16}/>} onClick={()=>{exportHandlers.close();setTimeout(()=>window.print(),250);}}>{ui("Друкувати або зберегти PDF","Print or save as PDF")}</Button>
                    <Button variant="default" onClick={()=>void download("docx")}>{ui("Зберегти у Word (.docx)","Save as Word (.docx)")}</Button>
                    <Button variant="default" onClick={()=>void download("md")}>{ui("Зберегти сторінку (.md)","Save page (.md)")}</Button>
                    <Button variant="default" onClick={()=>void download("txt")}>{ui("Зберегти текст (.txt)","Save text (.txt)")}</Button>
                    <Button variant="subtle" onClick={props.onExport}>{ui("Увесь простір у Markdown (.md)","Entire space as Markdown (.md)")}</Button>
                </Stack>
            </Modal>
            <PageInfoModal
                opened={infoOpened}
                onClose={infoHandlers.close}
                page={page}
                canVerify={canEdit && hasReviewInterval}
                verifying={verifying}
                onVerify={props.onVerify}
            />
        </>
    );
}

/** Icon-only shortcut with a tooltip. */
function IconAction({ label, icon, onClick }: { label: string; icon: ReactNode; onClick: () => void }) {
    return (
        <Tooltip label={label} withArrow>
            <ActionIcon size={32} variant="subtle" color="gray" className="page-action-icon" aria-label={label} onClick={onClick}>
                {icon}
            </ActionIcon>
        </Tooltip>
    );
}
