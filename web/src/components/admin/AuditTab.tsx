import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Group, Select, Stack, Text, Tooltip, type ComboboxData } from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import { Link } from "react-router-dom";
import { api, type AuditDto } from "../../api";
import { formatDateTime, formatRelative } from "../../format";
import { useAsync } from "../../hooks";
import { notifyError } from "../../notify";
import { ActorName } from "../Badges";
import { DataTable } from "../table/DataTable";
import { createDataTableColumnHelper, type DataTableColumnDef } from "../table/features";
import { AdminDatesProvider, localDayBounds } from "./adminDates";

const PAGE_SIZE = 50;
const NO_ENTRIES: AuditDto[] = [];
const auditRowId = (entry: AuditDto) => String(entry.id);
const hasDetail = (entry: AuditDto) => Object.keys(entry.detail ?? {}).length > 0;

/** Ukrainian labels for the resource types the audit log writes. */
const RESOURCE_LABELS: Record<string, string> = {
    page: "Сторінка",
    space: "Простір",
    comment: "Коментар",
    proposal: "Пропозиція",
    user: "Користувач",
    group: "Група",
    agent: "Агент",
    token: "Токен",
    grant: "Доступ",
    attachment: "Вкладення",
    template: "Шаблон",
    settings: "Налаштування",
    ai: "AI",
};

/** Ukrainian names for the event codes the server writes. An unknown code is shown as it is. */
const ACTION_LABELS: Record<string, string> = {
    "page.create": "Створено сторінку",
    "page.update": "Змінено сторінку",
    "page.move": "Переміщено сторінку",
    "page.delete": "Видалено сторінку",
    "page.undelete": "Відновлено сторінку з кошика",
    "page.verify": "Перевірено сторінку",
    "page.restore": "Відновлено версію сторінки",
    "space.create": "Створено простір",
    "space.update": "Змінено простір",
    "proposal.create": "Створено пропозицію",
    "proposal.accept": "Прийнято пропозицію",
    "proposal.reject": "Відхилено пропозицію",
    "proposal.withdraw": "Відкликано пропозицію",
    "comment.add": "Додано коментар",
    "comment.update": "Змінено коментар",
    "comment.delete": "Видалено коментар",
    "comment.resolve": "Змінено статус коментаря",
    "grant.set": "Надано доступ",
    "grant.remove": "Знято доступ",
    "user.create": "Створено користувача",
    "user.update": "Змінено користувача",
    "group.create": "Створено групу",
    "group.members": "Змінено склад групи",
    "agent.create": "Створено агента",
    "agent.update": "Змінено агента",
    "token.create": "Створено токен",
    "token.revoke": "Відкликано токен",
    "template.create": "Створено шаблон",
    "template.update": "Змінено шаблон",
    "template.delete": "Видалено шаблон",
    "attachment.upload": "Завантажено вкладення",
    "attachment.delete": "Видалено вкладення",
    "webhook.create": "Створено вебхук",
    "webhook.update": "Змінено вебхук",
    "webhook.delete": "Видалено вебхук",
    "ai.ask": "Питання до AI",
    "ai.page": "AI про сторінку",
    "ai.write": "AI-написання тексту",
    "ai.proposal": "AI-пропозиція",
    "voice.transcribe": "Розпізнавання мовлення",
    "settings.update": "Змінено налаштування",
    "diagram.create": "Створено діаграму",
};

function actionLabel(code: string): string {
    return ACTION_LABELS[code] ?? code;
}

/** Name of the resource from its audit detail: a page title, or a space, group or agent name. */
function resourceName(detail: Record<string, unknown>): string | null {
    for (const field of ["title", "name"]) {
        const value = detail[field];
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
}

/** App route of a resource that has its own screen; null when there is none. */
function resourceHref(entry: AuditDto): string | null {
    if (!entry.resourceId) return null;
    switch (entry.resourceType) {
        case "page":
            return `/p/${encodeURIComponent(entry.resourceId)}`;
        case "proposal":
            return `/proposals/${encodeURIComponent(entry.resourceId)}`;
        case "space": {
            const key = entry.detail?.key;
            return typeof key === "string" && key ? `/s/${encodeURIComponent(key)}` : null;
        }
        default:
            return null;
    }
}

/** Type label, resource name (a link when the app has a screen for it) and a faint short id, 8px apart. */
function ResourceCell({ entry }: { entry: AuditDto }) {
    if (!entry.resourceType) {
        return (
            <Text size="sm" c="var(--app-text-faint)" component="span">
                —
            </Text>
        );
    }
    const name = resourceName(entry.detail ?? {});
    const href = resourceHref(entry);
    return (
        <Group gap={8} wrap="nowrap" style={{ minWidth: 0, maxWidth: "100%" }}>
            <Text size="sm" c="var(--app-text-muted)" component="span" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>
                {RESOURCE_LABELS[entry.resourceType] ?? entry.resourceType}
            </Text>
            {name && (
                <>
                    <span aria-hidden style={{ color: "var(--app-text-faint)", flexShrink: 0 }}>
                        ·
                    </span>
                    {href ? (
                        <Text
                            component={Link}
                            to={href}
                            className="audit-resource-link"
                            size="sm"
                            truncate
                            c="var(--app-text)"
                            fw={550}
                            style={{ minWidth: 0 }}
                            onClick={(event) => event.stopPropagation()}
                        >
                            {name}
                        </Text>
                    ) : (
                        <Text size="sm" truncate c="var(--app-text)" style={{ minWidth: 0 }}>
                            {name}
                        </Text>
                    )}
                </>
            )}
            {entry.resourceId && (
                <span className="admin-mono admin-mono-faint" style={{ flexShrink: 0 }}>
                    {entry.resourceId.slice(0, 8)}
                </span>
            )}
        </Group>
    );
}

function renderAuditDetail(entry: AuditDto) {
    return <pre className="admin-detail">{JSON.stringify(entry.detail, null, 2)}</pre>;
}

interface ActorFilter {
    actorType?: string;
    actorId?: string;
}

/** Actor select value to the server filter: "type:user" is every person, "agent:<id>" is one agent. */
function parseActorFilter(value: string): ActorFilter {
    const separator = value.indexOf(":");
    if (separator < 0) return {};
    const scope = value.slice(0, separator);
    const id = value.slice(separator + 1);
    if (scope === "type") return { actorType: id };
    return { actorType: scope, actorId: id };
}

/** Sorted distinct values. The current selection stays in the list, so a picked value never vanishes from its Select. */
function distinctOptions(values: readonly string[], selected: string | null): { value: string; label: string }[] {
    const set = new Set(values);
    if (selected) set.add(selected);
    return [...set].sort((a, b) => a.localeCompare(b, "uk")).map((value) => ({ value, label: value }));
}

export function AuditTab() {
    const directory = useAsync(() => api.directory(), []);
    const [actor, setActor] = useState("");
    const [action, setAction] = useState<string | null>(null);
    const [resourceType, setResourceType] = useState<string | null>(null);
    const [range, setRange] = useState<[string | null, string | null]>([null, null]);
    const [entries, setEntries] = useState<AuditDto[]>(NO_ENTRIES);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [exhausted, setExhausted] = useState(false);
    const [error, setError] = useState<unknown>(undefined);
    // A failed request for older entries; the table pauses auto-loading until the user retries.
    const [loadMoreError, setLoadMoreError] = useState<unknown>(undefined);
    // Each change of a server-side filter starts a new generation; responses from older ones are dropped.
    const generation = useRef(0);
    const { actorType, actorId } = parseActorFilter(actor);

    useEffect(() => {
        const current = ++generation.current;
        setEntries(NO_ENTRIES);
        setLoading(true);
        setLoadingMore(false);
        setError(undefined);
        setLoadMoreError(undefined);
        api.listAudit({ limit: PAGE_SIZE, actorType, actorId })
            .then((list) => {
                if (current !== generation.current) return;
                setEntries(list);
                setExhausted(list.length < PAGE_SIZE);
            })
            .catch((err: unknown) => {
                if (current === generation.current) setError(err);
            })
            .finally(() => {
                if (current === generation.current) setLoading(false);
            });
    }, [actorType, actorId]);

    // Cursor paging: entries come newest first, so the last loaded id is the next `before`.
    const loadMore = useCallback(() => {
        const last = entries[entries.length - 1];
        if (!last || loadingMore || exhausted) return;
        const current = generation.current;
        setLoadingMore(true);
        setLoadMoreError(undefined);
        api.listAudit({ limit: PAGE_SIZE, before: last.id, actorType, actorId })
            .then((list) => {
                if (current !== generation.current) return;
                setEntries((previous) => [...previous, ...list]);
                setExhausted(list.length < PAGE_SIZE);
            })
            .catch((err: unknown) => {
                if (current !== generation.current) return;
                setLoadMoreError(err);
                notifyError(err, "Не вдалося завантажити старіші записи");
            })
            .finally(() => {
                if (current === generation.current) setLoadingMore(false);
            });
    }, [entries, loadingMore, exhausted, actorType, actorId]);

    const bounds = useMemo(() => {
        const from = range[0] ? localDayBounds(range[0]) : null;
        const to = range[1] ? localDayBounds(range[1]) : null;
        return { from: from?.start ?? null, to: to?.end ?? null };
    }, [range]);

    // Action, resource and period are not server filters, so they apply to the loaded entries.
    const visible = useMemo(
        () =>
            entries.filter((entry) => {
                if (action && entry.action !== action) return false;
                if (resourceType && entry.resourceType !== resourceType) return false;
                const time = Date.parse(entry.ts);
                if (bounds.from !== null && time < bounds.from) return false;
                if (bounds.to !== null && time > bounds.to) return false;
                return true;
            }),
        [entries, action, resourceType, bounds],
    );

    // Once the oldest loaded entry is older than the period, paging further cannot add matches.
    const oldest = entries[entries.length - 1];
    const passedRange = bounds.from !== null && oldest !== undefined && Date.parse(oldest.ts) < bounds.from;
    const hasMore = !exhausted && !passedRange;

    const actionOptions = useMemo(
        () => distinctOptions(entries.map((e) => e.action), action).map((o) => ({ ...o, label: actionLabel(o.value) })),
        [entries, action],
    );
    const resourceOptions = useMemo(
        () => distinctOptions(entries.flatMap((e) => (e.resourceType ? [e.resourceType] : [])), resourceType),
        [entries, resourceType],
    );

    const actorOptions = useMemo<ComboboxData>(() => {
        const people = directory.data?.users ?? [];
        const agents = directory.data?.agents ?? [];
        return [
            { value: "type:user", label: "Усі люди" },
            { value: "type:agent", label: "Усі агенти" },
            ...(people.length > 0
                ? [{ group: "Люди", items: people.map((u) => ({ value: `user:${u.id}`, label: u.name })) }]
                : []),
            ...(agents.length > 0
                ? [{ group: "Агенти", items: agents.map((a) => ({ value: `agent:${a.id}`, label: a.name })) }]
                : []),
        ];
    }, [directory.data]);

    const columns = useMemo<DataTableColumnDef<AuditDto>[]>(() => {
        const h = createDataTableColumnHelper<AuditDto>();
        return [
            h.accessor((entry) => entry.ts, {
                id: "ts",
                header: "Час",
                size: 160,
                cell: ({ row }) => (
                    <Tooltip label={formatDateTime(row.original.ts)} withArrow>
                        <Text size="sm" c="var(--app-text-muted)" component="span" style={{ whiteSpace: "nowrap" }}>
                            {formatRelative(row.original.ts)}
                        </Text>
                    </Tooltip>
                ),
            }),
            h.accessor((entry) => entry.actorName, {
                id: "actor",
                header: "Актор",
                size: 220,
                cell: ({ row }) => (
                    <ActorName
                        actor={{
                            id: row.original.actorId,
                            type: row.original.actorType === "agent" ? "agent" : "user",
                            name: row.original.actorName,
                        }}
                        size="sm"
                    />
                ),
            }),
            h.accessor((entry) => entry.action, {
                id: "action",
                header: "Дія",
                size: 200,
                cell: ({ getValue }) => (
                    <span className="admin-mono-chip admin-action-chip" title={getValue()}>
                        {actionLabel(getValue())}
                    </span>
                ),
            }),
            h.accessor((entry) => entry.resourceType ?? "", {
                id: "resource",
                header: "Ресурс",
                size: 320,
                cell: ({ row }) => <ResourceCell entry={row.original} />,
            }),
            h.accessor((entry) => JSON.stringify(entry.detail ?? {}), {
                id: "detail",
                header: "Деталі",
                size: 260,
                cell: ({ getValue }) => <span className="admin-mono admin-mono-faint dt-truncate">{getValue()}</span>,
            }),
        ];
    }, []);

    const filters = (
        <AdminDatesProvider>
            <Select
                aria-label="Актор"
                placeholder="Усі актори"
                data={actorOptions}
                value={actor || null}
                onChange={(value) => setActor(value ?? "")}
                searchable
                clearable
                nothingFoundMessage="Нікого не знайдено"
                size="sm"
                className="audit-filter"
            />
            <Select
                aria-label="Дія"
                placeholder="Усі дії"
                data={actionOptions}
                value={action}
                onChange={setAction}
                searchable
                clearable
                nothingFoundMessage="Такої дії немає"
                size="sm"
                className="audit-filter"
            />
            <Select
                aria-label="Тип ресурсу"
                placeholder="Усі ресурси"
                data={resourceOptions}
                value={resourceType}
                onChange={setResourceType}
                searchable
                clearable
                nothingFoundMessage="Такого ресурсу немає"
                size="sm"
                className="audit-filter"
            />
            <DatePickerInput
                type="range"
                aria-label="Період"
                placeholder="Період"
                value={range}
                onChange={setRange}
                locale="uk"
                valueFormat="D MMM YYYY"
                clearable
                size="sm"
                className="audit-filter"
            />
        </AdminDatesProvider>
    );

    return (
        <Stack gap="md">
            <Text size="sm" c="var(--app-text-muted)" className="admin-lead">
                Усі зміни фіксуються: хто, що і коли зробив
            </Text>

            <DataTable
                label="Журнал дій"
                data={visible}
                total={entries.length}
                columns={columns}
                getRowId={auditRowId}
                loading={loading}
                error={error}
                errorTitle="Не вдалося завантажити журнал"
                emptyTitle={entries.length > 0 ? "Нічого не знайдено" : "Записів немає"}
                emptyDescription={
                    entries.length > 0
                        ? "Жоден завантажений запис не відповідає фільтрам. Змініть фільтри або покажіть старіші записи."
                        : undefined
                }
                filters={filters}
                exportFileName="audit"
                initialColumnVisibility={{ detail: false }}
                canExpand={hasDetail}
                renderDetail={renderAuditDetail}
                virtualize
                hasMore={hasMore}
                loadingMore={loadingMore}
                loadMoreError={loadMoreError}
                onLoadMore={loadMore}
            />
        </Stack>
    );
}
