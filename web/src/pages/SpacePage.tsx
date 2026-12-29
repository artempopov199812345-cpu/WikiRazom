import { useText } from "../settings/SettingsProvider";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { Button, Modal, Stack, Text, SegmentedControl } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconDownload, IconEyeCheck, IconEyePlus, IconFileText, IconKey, IconPencil, IconPlus, IconTemplate, IconTrash } from "@tabler/icons-react";
import { api, ApiError, type PageMetaDto, type SpaceDto, type TreeNode } from "../api";
import { useMe } from "../components/AuthContext";
import { ActorAvatar } from "../components/ActorAvatar";
import { CreatePageModal } from "../components/CreatePageModal";
import { GoogleImportButton } from "../google/GoogleImportAction";
import { FreshnessBadge } from "../components/Badges";
import { AppPage, EmptyState, ErrorAlert, PageHeader, Surface } from "../components/Common";
import { EmptySpaceIllustration } from "../components/illustrations";
import { CompactRow, CompactRowsSkeleton, QuietEmpty } from "../components/home/PageRow";
import { PermissionsDrawer } from "../components/PermissionsDrawer";
import { PageEmoji } from "../components/page/PageEmoji";
import { SpaceDiagrams } from "../components/SpaceDiagrams";
import { SpaceFormModal } from "../components/SpaceFormModal";
import { useSpaceContext } from "../components/SpaceContext";
import { useWatching } from "../components/notices/useWatching";
import { type SpaceHeroTool, SpaceHero } from "../components/space/SpaceHero";
import { StartHere } from "../components/space/StartHere";
import { TemplatesModal } from "../components/space/TemplatesModal";
import { TrashModal } from "../components/space/TrashModal";
import { discovery, type DiscoveryItem } from "../discovery";
import { downloadMarkdownBundle } from "../exportMarkdown";
import { notifyError } from "../notify";
import { pluralUk } from "../format";
import { formatShortTime } from "../components/home/shortTime";
import { type AsyncState, useAsync } from "../hooks";
import { atLeast, LEVEL_LABELS } from "../levels";

type PagesView = "tree" | "recent";

const PAGE_VIEWS: { label: string; value: PagesView }[] = [
    { label: "Структура", value: "tree" },
    { label: "Нещодавні", value: "recent" },
];

/** Changes shown in the "Нещодавні" view and, trimmed, in the side block. */
const RECENT_LIMIT = 30;
const SIDE_RECENT_COUNT = 5;

export function SpacePage() {
    const ui=useText();
    const { spaceKey = "" } = useParams();
    const me = useMe();
    const { setSpace, treeRev, bumpTree, treeCache, treeError, reloadTree } = useSpaceContext();

    const spaceState = useAsync(() => api.getSpace(spaceKey), [spaceKey]);
    const space = spaceState.data;

    useEffect(() => {
        if (space) setSpace(space);
    }, [space, setSpace]);

    const tree = {
        data: treeCache && treeCache.spaceId === space?.id ? treeCache.nodes : undefined,
        error: treeError,
        reload: reloadTree,
    };
    const recent = useAsync(space ? () => discovery.recentChanges(RECENT_LIMIT, space.id) : null, [space?.id, treeRev]);
    // Who changed each page and when: joined to the tree by id. Without it (an older server) the rows simply have no meta.
    const pagesMeta = useAsync(space ? () => api.getPagesMeta(space.id) : null, [space?.id, treeRev]);
    const metaById = useMemo(() => new Map((pagesMeta.data ?? []).map((meta) => [meta.id, meta])), [pagesMeta.data]);

    const watching = useWatching(space ? { type: "space", id: space.id } : null);
    const [createOpened, createHandlers] = useDisclosure(false);
    const [editOpened, editHandlers] = useDisclosure(false);
    const [permsOpened, permsHandlers] = useDisclosure(false);
    const [templatesOpened, templatesHandlers] = useDisclosure(false);
    const [trashOpened, trashHandlers] = useDisclosure(false);
    const [exporting, setExporting] = useState(false);
    const [exportOpened,exportHandlers]=useDisclosure(false);
    const [view, setView] = useState<PagesView>("tree");

    if (spaceState.error !== undefined && space === undefined) {
        if (spaceState.error instanceof ApiError && spaceState.error.status === 404) {
            return (
                <AppPage>
                    <PageHeader title="Простір" />
                    <EmptyState
                        bordered
                        title="Простір не знайдено"
                        description="Можливо, ключ простору змінено або у вас немає доступу."
                        action={
                            <Button variant="default" component={Link} to="/">
                                {ui("На головну","Go home")}</Button>
                        }
                    />
                </AppPage>
            );
        }
        return (
            <AppPage>
                <PageHeader title="Простір" />
                <ErrorAlert error={spaceState.error} title="Не вдалося відкрити простір" />
            </AppPage>
        );
    }

    if (!space) {
        return (
            <AppPage>
                <PageHeader title="Простір" />
                <CompactRowsSkeleton rows={4} roomy />
            </AppPage>
        );
    }

    const topLevel = (tree.data ?? []).filter((node) => node.parentId === null);
    const childCounts = countChildren(tree.data ?? []);
    const canCreate = atLeast(space.level, "edit");
    const canManagePerms = space.level === "admin" || me.isAdmin;

    const exportSpace = async (format:"zip"|"docx"|"md"="md") => {
        setExporting(true);
        try {
            const files = await api.exportSpace(space.id);
            if(format==="docx"){
                const {wordExport}=await import("../wordExport");
                const blob=await wordExport(space.name,files.map(f=>f.contentMd).join("\n\n---\n\n"));
                const a=document.createElement("a");
                a.download=space.key+".docx";
                a.href=URL.createObjectURL(blob);
                a.click();
                setTimeout(()=>URL.revokeObjectURL(a.href),30000);
                return;
            }
            if(format==="zip"){
                const {zipSync,strToU8}=await import("fflate");
                const records=Object.fromEntries(files.map((f,i)=>[String(i+1).padStart(4,"0")+"-"+f.path.replace(/[^\p{L}\p{N}_. -]/gu,"_").slice(0,150).replace(/\.md$/i,"")+".md",strToU8(f.contentMd)]));
                const a=document.createElement("a");
                a.download=space.key+".zip";
                a.href=URL.createObjectURL(new Blob([new Uint8Array(zipSync(records))],{type:"application/zip"}));
                a.click();
                setTimeout(()=>URL.revokeObjectURL(a.href),30000);
                return;
            }
            downloadMarkdownBundle(`${space.key}.md`, files);
        } catch (error) {
            notifyError(error, "Не вдалося експортувати простір");
        } finally {
            setExporting(false);
        }
    };

    /** A space the settings or the pins just saved: the header, the sidebar and the showcase take it as it is. */
    const applySaved = (saved: SpaceDto) => {
        spaceState.setData(saved);
        setSpace(saved);
    };

    const pagesLabel = `${space.pageCount} ${pluralUk(space.pageCount, "сторінка", "сторінки", "сторінок")}`;

    const primaryActions = (
        <>
            {canCreate && (
                <Button leftSection={<IconPlus size={16} />} onClick={createHandlers.open} data-tour="new-page">
                    {ui("Нова сторінка","New page")}</Button>
            )}
            {canCreate && <GoogleImportButton request={{ kind: "space", spaceId: space.id }} label="Імпорт з Google Drive" />}
        </>
    );
    const tools: SpaceHeroTool[] = [];
    if (watching.state !== undefined) {
        tools.push({
            key: "watch",
            label: watching.state ? ui("Не стежити за новими сторінками", "Stop following new pages") : ui("Стежити за новими сторінками", "Follow new pages"),
            Icon: watching.state ? IconEyeCheck : IconEyePlus,
            onClick: () => void watching.toggle(),
        });
    }
    if (me.isAdmin) tools.push({ key: "edit", label: ui("Редагувати простір","Edit space"), Icon: IconPencil, onClick: editHandlers.open });
    if (canManagePerms) tools.push({ key: "perms", label: ui("Права доступу","Permissions"), Icon: IconKey, onClick: permsHandlers.open });
    tools.push({ key: "export", label: ui("Експорт простору","Export space"), Icon: IconDownload, onClick:exportHandlers.open, loading:exporting });
    if (canManagePerms) tools.push({ key: "templates", label: ui("Шаблони сторінок", "Page templates"), Icon: IconTemplate, onClick: templatesHandlers.open });
    if (canManagePerms) tools.push({ key: "trash", label: ui("Кошик", "Trash"), Icon: IconTrash, onClick: trashHandlers.open });

    let treeBody: ReactNode;
    if (failed(tree)) {
        treeBody = (
            <div className="home-pad">
                <ErrorAlert error={tree.error} title="Не вдалося завантажити сторінки" />
            </div>
        );
    } else if (tree.data === undefined) {
        treeBody = <CompactRowsSkeleton rows={4} roomy />;
    } else if (topLevel.length === 0) {
        treeBody = (
            <EmptyState
                illustration={<EmptySpaceIllustration size={144} />}
                title={ui("У просторі ще немає сторінок","No pages in this space yet")}
                description={canCreate ? "Створіть першу сторінку, щоб почати." : "Сторінки з'являться тут, щойно їх створять."}
                action={
                    canCreate ? (
                        <Button variant="default" leftSection={<IconPlus size={16} />} onClick={createHandlers.open}>
                            {ui("Нова сторінка","New page")}</Button>
                    ) : undefined
                }
            />
        );
    } else {
        treeBody = (
            <div className="home-rows">
                {topLevel.map((node) => (
                    <TopLevelRow key={node.id} node={node} childCount={childCounts.get(node.id) ?? 0} meta={metaById.get(node.id)} />
                ))}
            </div>
        );
    }

    return (
        <AppPage>
            <Modal title={ui("Експорт простору","Export space")} opened={exportOpened} onClose={exportHandlers.close} centered size="sm">
                <Stack>
                    <Text size="sm">{ui("Лише доступні вам статті. Вкладення та історія не входять до експорту.","Only pages you can read. Attachments and revision history are excluded.")}</Text>
                    <Button variant="light" loading={exporting} onClick={()=>void exportSpace("docx")}>{ui("Простір у Word (.docx)","Space as Word (.docx)")}</Button>
                    <Button variant="default" loading={exporting} onClick={()=>void exportSpace("zip")}>{ui("Архів статей (.zip)","Page archive (.zip)")}</Button>
                    <Button variant="default" loading={exporting} onClick={()=>void exportSpace()}>{ui("Експорт у Markdown (.md)","Export Markdown (.md)")}</Button>
                </Stack>
            </Modal>
            <SpaceHero
                space={space}
                primaryActions={primaryActions}
                tools={tools}
                meta={
                    <div className="space-meta">
                        {pagesLabel}
                        <span className="meta-dot">Ваш рівень: {LEVEL_LABELS[space.level]}</span>
                    </div>
                }
            />

            <StartHere
                space={space}
                pages={tree.data}
                pagesError={tree.data === undefined ? tree.error : undefined}
                onRetryPages={tree.reload}
                canEdit={me.isAdmin}
                onSaved={applySaved}
            />

            <div className="page-split">
                <div className="page-split-main">
                    <Surface
                        title={blockTitle(ui("Сторінки","Pages"))}
                        action={
                            <div className="segment-scroll">
                                <SegmentedControl
                                    size="xs"
                                    value={view}
                                    onChange={(value) => setView(value as PagesView)}
                                    data={PAGE_VIEWS}
                                    aria-label="Вигляд списку сторінок"
                                />
                            </div>
                        }
                        flush
                    >
                        {view === "tree" ? treeBody : <RecentBody recent={recent} roomy />}
                    </Surface>
                </div>

                <div className="page-split-side">
                    {view === "tree" && (tree.data?.length ?? 2) > 1 && <Surface title={blockTitle(ui("Нещодавні зміни","Recent changes"))} flush>
                        <RecentBody recent={recent} limit={SIDE_RECENT_COUNT} />
                    </Surface>}

                    <SpaceDiagrams spaceId={space.id} canCreate={canCreate} />
                </div>
            </div>

            {canCreate && (
                <CreatePageModal opened={createOpened} onClose={createHandlers.close} spaceId={space.id} parentId={null} />
            )}
            {me.isAdmin && (
                <SpaceFormModal
                    opened={editOpened}
                    onClose={editHandlers.close}
                    space={space}
                    onSaved={(saved) => {
                        applySaved(saved);
                        bumpTree();
                    }}
                />
            )}
            {canManagePerms && <TemplatesModal opened={templatesOpened} onClose={templatesHandlers.close} space={space} />}
            {canManagePerms && <TrashModal opened={trashOpened} onClose={trashHandlers.close} space={space} onRestored={bumpTree} />}
            {canManagePerms && (
                <PermissionsDrawer
                    opened={permsOpened}
                    onClose={permsHandlers.close}
                    resourceType="space"
                    resourceId={space.id}
                    title={space.name}
                />
            )}
        </AppPage>
    );
}

function blockTitle(text: string): ReactNode {
    return <h2 className="home-block-title">{text}</h2>;
}

function failed<T>(state: Pick<AsyncState<T>, "data" | "error">): boolean {
    return state.error !== undefined && state.data === undefined;
}

function TopLevelRow({ node, childCount, meta }: { node: TreeNode; childCount: number; meta?: PageMetaDto }) {
    const ui=useText();
    return (
        <CompactRow
            to={`/p/${node.id}`}
            roomy
            icon={node.icon ? <PageEmoji icon={node.icon} /> : <IconFileText size={16} stroke={1.6} />}
            title={node.title || ui("Без назви","Untitled")}
            meta={<StructureMeta meta={meta} />}
            end={
                <>
                    {node.status === "draft" && <span className="home-draft">{ui("Чернетка","Draft")}</span>}
                    {childCount > 0 && (
                        <span className="home-count-chip" title={`${childCount} ${pluralUk(childCount, "підсторінка", "підсторінки", "підсторінок")}`}>
                            {childCount}
                        </span>
                    )}
                    {node.stale && <FreshnessBadge page={node} />}
                </>
            }
        />
    );
}

/**
 * When a page changed and who changed it, at the right of a structure row. The slot keeps its width while the metadata
 * loads or when it is missing, so the rows do not shift when it arrives.
 */
function StructureMeta({ meta }: { meta?: PageMetaDto }) {
    if (!meta) return <span className="space-tree-meta" aria-hidden />;
    return (
        <span className="space-tree-meta">
            <time dateTime={meta.updatedAt}>{formatShortTime(meta.updatedAt)}</time>
            {meta.updatedBy && (
                <span className="space-tree-author">
                    <ActorAvatar actor={meta.updatedBy} size="sm" />
                </span>
            )}
        </span>
    );
}

/** Latest changes in the space: who and when on the right. */
function RecentBody({ recent, limit, roomy }: { recent: AsyncState<DiscoveryItem[]>; limit?: number; roomy?: boolean }) {
    const ui=useText();
    if (failed(recent)) return <QuietEmpty icon={<IconFileText size={16} stroke={1.6} />}>Нещодавні зміни поки недоступні.</QuietEmpty>;
    if (recent.data === undefined) return <CompactRowsSkeleton rows={limit ?? 4} roomy={roomy} />;
    const items = limit ? recent.data.slice(0, limit) : recent.data;
    if (items.length === 0) return <QuietEmpty icon={<IconFileText size={16} stroke={1.6} />}>{ui("У просторі ще немає змін.","No changes in this space yet.")}</QuietEmpty>;
    return (
        <div className="home-rows">
            {items.map((item) => {
                const when = formatShortTime(item.updatedAt);
                return (
                    <CompactRow
                        key={item.pageId}
                        to={`/p/${item.pageId}`}
                        roomy={roomy}
                        icon={<IconFileText size={16} stroke={1.6} />}
                        title={item.title || ui("Без назви","Untitled")}
                        meta={
                            item.updatedBy ? (
                                <>
                                    {item.updatedBy.name}
                                    <span className="meta-dot">{when}</span>
                                </>
                            ) : (
                                when
                            )
                        }
                    />
                );
            })}
        </div>
    );
}

function countChildren(nodes: TreeNode[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const node of nodes) {
        if (node.parentId) counts.set(node.parentId, (counts.get(node.parentId) ?? 0) + 1);
    }
    return counts;
}
