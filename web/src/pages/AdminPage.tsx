import { useText } from "../settings/SettingsProvider";
import { useEffect,useState } from "react";
import { api } from "../api";
import { useAsync } from "../hooks";
import { Button, Paper, SimpleGrid, Stack, Tabs, Text, Table, Alert } from "@mantine/core";
import { useSearchParams } from "react-router-dom";
import { IconAdjustments, IconHistory, IconRobot, IconUsers, IconUsersGroup } from "@tabler/icons-react";
import { useMe } from "../components/AuthContext";
import { AppPage, EmptyState, PageHeader } from "../components/Common";
import { UsersTab } from "../components/admin/UsersTab";
import { GroupsTab } from "../components/admin/GroupsTab";
import { AgentsTab } from "../components/admin/AgentsTab";
import { AuditTab } from "../components/admin/AuditTab";
import { SettingsTab } from "../components/admin/SettingsTab";

const TABS = ["users", "groups", "agents", "audit", "storage", "status", "settings"] as const;
type AdminTab = (typeof TABS)[number];

function isAdminTab(value: string | null): value is AdminTab {
    return value !== null && (TABS as readonly string[]).includes(value);
}

export function AdminPage() {
    const ui=useText();
    const me = useMe();
    const [searchParams, setSearchParams] = useSearchParams();
    const requested = searchParams.get("tab");
    const tab: AdminTab = isAdminTab(requested) ? requested : "users";

    // Leaving the settings tab with unsaved changes is guarded by the router, see SettingsTab.
    const selectTab = (value: AdminTab) => {
        if (value === tab) return;
        setSearchParams(value === "users" ? {} : { tab: value }, { replace: true });
    };

    return (
        <AppPage width="wide">
            <PageHeader
                eyebrow="Робочий простір"
                title={ui("Адміністрування","Administration")}
                description="Користувачі, групи, агенти, налаштування і журнал дій у одному місці."
            />

            {!me.isAdmin ? (
                <EmptyState
                    bordered
                    title="Доступ обмежено"
                    description="Цей розділ доступний лише адміністраторам простору."
                />
            ) : (
                <Tabs value={tab} onChange={(value) => isAdminTab(value) && selectTab(value)} keepMounted={false} className="admin-tabs">
                    <Tabs.List className="admin-tab-list">
                        <Tabs.Tab value="users" leftSection={<IconUsers size={16} stroke={1.8} />}>
                            {ui("Користувачі","Users")}</Tabs.Tab>
                        <Tabs.Tab value="groups" leftSection={<IconUsersGroup size={16} stroke={1.8} />}>
                            {ui("Групи","Groups")}</Tabs.Tab>
                        <Tabs.Tab value="agents" leftSection={<IconRobot size={16} stroke={1.8} />}>
                            {ui("Агенти","Agents")}</Tabs.Tab>
                        <Tabs.Tab value="audit" leftSection={<IconHistory size={16} stroke={1.8} />}>
                            Аудит
                        </Tabs.Tab>
                        <Tabs.Tab value="status">{ui("Стан системи","System health")}</Tabs.Tab>
                        <Tabs.Tab value="storage">{ui("Сховище","Storage")}</Tabs.Tab>
                        <Tabs.Tab value="settings" leftSection={<IconAdjustments size={16} stroke={1.8} />}>
                            {ui("Налаштування","Settings")}</Tabs.Tab>
                    </Tabs.List>

                    <Tabs.Panel value="users" pt="lg">
                        <UsersTab />
                    </Tabs.Panel>
                    <Tabs.Panel value="groups" pt="lg">
                        <GroupsTab />
                    </Tabs.Panel>
                    <Tabs.Panel value="agents" pt="lg">
                        <AgentsTab />
                    </Tabs.Panel>
                    <Tabs.Panel value="audit" pt="lg">
                        <AuditTab />
                    </Tabs.Panel>
                    <Tabs.Panel value="status" pt="lg"><SystemStatus /></Tabs.Panel>
                    <Tabs.Panel value="storage" pt="lg"><Storage/></Tabs.Panel>
                    <Tabs.Panel value="settings" pt="lg">
                        <SettingsTab />
                    </Tabs.Panel>
                </Tabs>
            )}
        </AppPage>
    );
}

function SystemStatus() {
    const ui = useText();
    const { data: m, loading, error, reload } = useAsync(api.systemMetrics, []);
    const cards = m ? [
        [ui("Пам’ять процесу", "Process memory"), m.rssMb + " MiB"],
        [ui("Середнє навантаження CPU від запуску", "Mean CPU usage since start"), m.averageCpuCores + ui(" ядра", " cores")],
        [ui("Вільно на диску застосунку", "Free on app disk"), m.appDiskFreeBytes === null ? "—" : (m.appDiskFreeBytes / 2**30).toFixed(1) + " GiB"],
        [ui("Затримка циклу подій p99", "Event loop delay p99"), m.eventLoop.p99Ms + ui(" мс", " ms")],
        [ui("З’єднання з БД", "Database connections"), "mode" in m.db ? "PGlite" : "PostgreSQL " + m.db.total + " / " + m.db.max],
        [ui("Очікують з’єднання", "Waiting for a connection"), "mode" in m.db ? "—" : m.db.waiting],
        [ui("Активні запити агентів", "Active agent requests"), m.limits.agentSlotsInUse],
        [ui("Завантаження вкладень", "Active uploads"), m.limits.attachmentSlotsInUse],
    ] : [];
    return <Stack>
        <Button variant="light" w="fit-content" loading={loading} onClick={reload}>{ui("Оновити показники", "Refresh metrics")}</Button>
        {!!error && <Alert color="red">{ui("Не вдалося отримати показники", "Could not load metrics")}</Alert>}
        <SimpleGrid cols={{ base: 1, xs: 2, md: 3 }} aria-live="polite">
            {cards.map(([label, value]) => <Paper key={label} withBorder p="md">
                <Text size="sm" c="dimmed">{label}</Text>
                <Text fw={600} size="lg">{value}</Text>
            </Paper>)}
        </SimpleGrid>
    </Stack>;
}

function Storage(){
    const ui=useText();
    const [data,set]=useState<{free:number|null;bytes:number;blobs:number;quota:number;spaceQuota:number;spaces:{id:string;name:string;files:number;bytes:number}[]}>();
    const [failed,fail]=useState(false);
    useEffect(()=>{fetch("/api/admin/storage",{cache:"no-store"}).then(r=>{if(!r.ok) throw Error();return r.json()}).then(set).catch(()=>fail(true))},[]);
    if(failed)return <Alert color="red">{ui("Помилка завантаження","Could not load usage")}</Alert>;
    if(!data)return <Text>…</Text>;
    const size=(n:number)=>n<1024?n+" B":(n/1048576).toFixed(3)+" MiB";
    const cap=(n:number)=>n?size(n):"∞";
    return <>
        <Text>{ui("Вкладення вікі","Wiki attachments")} · {size(data.bytes)} / {cap(data.quota)} · {data.blobs} {ui("унікальних файлів","unique files")}</Text>
        <Text c="dimmed">{ui("Заощаджено","Saved")} {size(Math.max(0,data.spaces.reduce((v,s)=>v+s.bytes,0)-data.bytes))} · {ui("Квота простору","Per space")} {cap(data.spaceQuota)}{data.free!==null && <> · {ui("Вільно на диску","Free on disk")} {size(data.free)}</>}</Text>
        <Table><Table.Thead><Table.Tr><Table.Th>{ui("Простір","Space")}</Table.Th><Table.Th>{ui("Файли","Files")}</Table.Th><Table.Th>{ui("Обсяг","Size")}</Table.Th></Table.Tr></Table.Thead>
        <Table.Tbody>{data.spaces.map(s=><Table.Tr key={s.id}><Table.Td>{s.name}</Table.Td><Table.Td>{s.files}</Table.Td><Table.Td>{size(s.bytes)}</Table.Td></Table.Tr>)}</Table.Tbody></Table>
    </>;
}
