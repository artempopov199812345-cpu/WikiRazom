import { useText } from "../settings/SettingsProvider";
import { QuickPreferences } from "../settings/QuickPreferences";
import { ChangePasswordModal } from "./ChangePasswordModal";
import { IdentityButton, useIdentityStatus } from "./IdentityButton";
import { useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useMatch, useNavigate } from "react-router-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ActionIcon, Avatar, Group, Menu, ScrollArea, Text, Tooltip, UnstyledButton, useComputedColorScheme, useMantineColorScheme } from "@mantine/core";
import {
    IconBook,
    IconChevronRight,
    IconClockExclamation,
    IconGitPullRequest,
    IconHome,
    IconKey,
    IconLogout,
    IconMoon,
    IconPlus,
    IconSchema,
    IconSearch,
    IconSettings,
    IconSparkles,
    IconStarFilled,
    IconSun,
    IconUser,
} from "@tabler/icons-react";
import { api,systemLabel } from "../api";
import { useFavorites, type FavoriteItem } from "../discovery";
import { atLeast } from "../levels";
import { useAsync } from "../hooks";
import { notifyError } from "../notify";
import { ConfirmModal, LoadingLines } from "./Common";
import { useAuth, useMe } from "./AuthContext";
import { useSpaceContext } from "./SpaceContext";
import { useSidebarCounts } from "./useSidebarCounts";
import { PageTree } from "./PageTree";
import { CreatePageModal } from "./CreatePageModal";
import { SpaceIcon } from "./SpaceIcon";
import { BrandMark } from "./BrandMark";
import { NoticeBell } from "./notices/NoticeBell";
import { useAiPanel, useAiStatus } from "../ai";
import { useAiFeature, useSettings } from "../settings/SettingsProvider";

interface NavItemProps {
    to: string;
    label: string;
    icon: ReactNode;
    active: boolean;
    onNavigate: () => void;
    count?: number;
    quietCount?: boolean;
    /** data-tour target of the spotlight tour (components/onboarding/tourSteps.ts). */
    tour?: string;
}

function NavItem({ to, label, icon, active, onNavigate, count, quietCount, tour }: NavItemProps) {
    return (
        <Link to={to} className="nav-item" data-active={active} aria-current={active ? "page" : undefined} onClick={onNavigate} data-tour={tour}>
            {icon !== undefined && <span className="nav-item-icon">{icon}</span>}
            <span className="nav-item-label">{label}</span>
            {count !== undefined && count > 0 && <span className={`nav-count${quietCount ? " is-quiet" : ""}`}>{count > 99 ? "99+" : count}</span>}
        </Link>
    );
}

/** Max starred pages in the sidebar; the full list lives on the home page. */
const FAVORITES_LIMIT = 8;

/** "Обране" section: starred pages, shared with the star button and the search palette through useFavorites. */
function FavoritesSection({ activePageId, onNavigate }: { activePageId: string | null; onNavigate: () => void }) {
    const ui=useText();
    const favorites = useFavorites();
    const reduce = useReducedMotion();
    const items: FavoriteItem[] = favorites.items.slice(0, FAVORITES_LIMIT);

    // Hidden once loaded and empty. A failed load (backend missing) also hides it instead of showing an error in the nav.
    if (favorites.loaded && items.length === 0) return null;

    return (
        <>
            <div className="nav-section-title" id="sidebar-favorites">{ui("Обране","Favorites")}</div>
            {!favorites.loaded ? (
                <div style={{ padding: "4px 10px" }}>
                    <LoadingLines rows={2} />
                </div>
            ) : (
                <div data-tour="favorites" style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                    {/* Starring or unstarring fades and slides the row in or out; rows around it glide into place. */}
                    <AnimatePresence initial={false}>
                        {items.map((item) => {
                            const title = item.title || ui("Без назви","Untitled");
                            const active = item.pageId === activePageId;
                            return (
                                <motion.div
                                    key={item.pageId}
                                    layout={reduce ? false : "position"}
                                    initial={reduce ? false : { opacity: 0, x: -6 }}
                                    animate={{ opacity: 1, x: 0 }}
                                    exit={reduce ? { opacity: 0 } : { opacity: 0, x: -6 }}
                                    transition={{ duration: reduce ? 0 : 0.14, ease: "easeOut" }}
                                >
                                    <Link
                                        to={`/p/${item.pageId}`}
                                        className="nav-item"
                                        data-active={active}
                                        aria-current={active ? "page" : undefined}
                                        title={title}
                                        onClick={onNavigate}
                                    >
                                        <span className="nav-item-icon nav-item-star" aria-hidden>
                                            <IconStarFilled size={15} />
                                        </span>
                                        <span className="nav-item-label">{title}</span>
                                    </Link>
                                </motion.div>
                            );
                        })}
                    </AnimatePresence>
                </div>
            )}
        </>
    );
}

/** Compact "Схеми" group under the page tree; links stay in the workspace. Hidden when empty or studio is off. */
function SidebarDiagrams({ spaceId, onNavigate }: { spaceId: string; onNavigate: () => void }) {
    const ui=useText();
    const { diagramRev } = useSpaceContext();
    const diagrams = useAsync(() => api.listDiagrams(spaceId), [spaceId, diagramRev]);
    if (!diagrams.data || diagrams.data.length === 0) return null;

    return (
        <>
            <div className="nav-section-title">{ui("Схеми","Diagrams")}</div>
            {diagrams.data.map((diagram) => (
                <a key={diagram.id} href={diagram.url} className="nav-item" onClick={onNavigate} title={diagram.name}>
                    <span className="nav-item-icon">
                        <IconSchema size={16} />
                    </span>
                    <span className="nav-item-label">{diagram.name}</span>
                </a>
            ))}
        </>
    );
}

export function Sidebar({ onNavigate, onSearch }: { onNavigate: () => void; onSearch: () => void }) {
    const ui=useText();
    const me = useMe();
    const { settings } = useSettings();
    const { space, treeRev, proposalRev } = useSpaceContext();
    const location = useLocation();
    const pageMatch = useMatch("/p/:pageId");
    const activePageId = pageMatch?.params.pageId ?? null;
    const inSpaceArea = location.pathname.startsWith("/s/") || location.pathname.startsWith("/p/");
    const [createOpened, setCreateOpened] = useState(false);

    const spaces = useAsync(() => api.listSpaces(), [treeRev]);
    const showCounts = settings.appearance.showSidebarCounts;
    // Not keyed on the pathname: a click through the wiki must not re-run the server-side counts.
    const counts = useSidebarCounts({ enabled: showCounts, treeRev, proposalRev });

    const ai = useAiPanel();
    const aiStatus = useAiStatus();
    const aiPanel = useAiFeature("featurePanel");
    const canCreateRoot = space !== null && atLeast(space.level, "edit");
    const section = (path: string) => location.pathname.startsWith(path);
    // The sidebar's scroll viewport: the only element the tree may scroll when the active page changes.
    const scrollRef = useRef<HTMLDivElement | null>(null);

    return (
        <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
            <div style={{ padding: "12px 12px 8px" }}>
                <Group className="sidebar-brand" gap={4} wrap="nowrap">
                <UnstyledButton style={{flex:1,minWidth:0}} component={Link} to="/" className="workspace-switch" aria-label={ui("На головну","Go home")} onClick={onNavigate}>
                    <Group gap={10} wrap="nowrap">
                        <BrandMark />
                        <div style={{ minWidth: 0 }}>
                            <Text fw={700} size="md" truncate title={settings.general.workspaceName} className="brand-title" lh={1.2}>
                                {settings.general.workspaceName}
                            </Text>
                            <Text size="xs" truncate title={systemLabel(settings.general.tagline)} c="var(--app-text-faint)" lh={1.2}>
                                {systemLabel(settings.general.tagline)}
                            </Text>
                        </div>
                    </Group>
                </UnstyledButton>

                <NoticeBell />
                <QuickPreferences />
                </Group>
                <UnstyledButton onClick={onSearch} className="search-trigger" aria-label={ui("Пошук (Ctrl+K)","Search (Ctrl+K)")} mt={10} data-tour="search">
                    <Group gap={8} wrap="nowrap" justify="space-between">
                        <Group gap={8} wrap="nowrap">
                            <IconSearch size={15} />
                            <Text size="sm" c="inherit">
                                {ui("Пошук","Search")}</Text>
                        </Group>
                        <span className="kbd-hint">Ctrl K</span>
                    </Group>
                </UnstyledButton>

                <nav aria-label={ui("Основна навігація","Main navigation")} style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 1 }}>
                    <NavItem to="/" label={ui("Головна","Home")} icon={<IconHome size={17} />} active={location.pathname === "/"} onNavigate={onNavigate} />
                    {aiStatus.enabled && aiPanel && (
                        <button
                            type="button"
                            className="nav-item nav-item-ai"
                            onClick={() => {
                                ai.openWiki();
                                onNavigate();
                            }}
                        >
                            <span className="nav-item-icon">
                                <IconSparkles size={17} />
                            </span>
                            <span className="nav-item-label">AI-асистент</span>
                        </button>
                    )}
                    <a className="nav-item" href="/studio/" onClick={onNavigate}>
                        <span className="nav-item-icon"><IconSchema size={17} /></span>
                        <span className="nav-item-label">{ui("Студія схем","Diagram studio")}</span>
                    </a>
                    <NavItem
                        to="/proposals"
                        label={ui("Пропозиції","Suggestions")}
                        tour="proposals"
                        icon={<IconGitPullRequest size={17} />}
                        active={section("/proposals")}
                        onNavigate={onNavigate}
                        count={showCounts ? counts.openProposals : undefined}
                    />
                    <NavItem
                        to="/stale"
                        label={ui("Актуалізація","Review queue")}
                        tour="stale"
                        icon={<IconClockExclamation size={17} />}
                        active={section("/stale")}
                        onNavigate={onNavigate}
                        count={showCounts ? counts.stale : undefined}
                        quietCount
                    />
                    {me.isAdmin && (
                        <NavItem to="/admin" label={ui("Адміністрування","Administration")} icon={<IconSettings size={17} />} active={section("/admin")} onNavigate={onNavigate} />
                    )}
                </nav>
            </div>

            <ScrollArea style={{ flex: 1, minHeight: 0 }} type="hover" scrollbarSize={6} px={12} viewportRef={scrollRef}>
                <FavoritesSection activePageId={activePageId} onNavigate={onNavigate} />
                <div className="nav-section-title" id="sidebar-spaces">{ui("Простори","Spaces")}</div>
                {spaces.loading && spaces.data === undefined ? (
                    <div style={{ padding: "4px 10px" }}>
                        <LoadingLines rows={3} />
                    </div>
                ) : spaces.error !== undefined && spaces.data === undefined ? (
                    <Text size="xs" c="red" px={10}>
                        {ui("Не вдалося завантажити простори","Could not load spaces")}
                    </Text>
                ) : (
                    <div data-tour="spaces" style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                        {(spaces.data ?? []).map((item) => (
                            <NavItem
                                key={item.id}
                                to={`/s/${item.key}`}
                                label={item.name}
                                icon={settings.appearance.showSpaceIcons ? <SpaceIcon value={item.icon} size={20} /> : undefined}
                                active={inSpaceArea && space?.key === item.key && location.pathname.startsWith("/s/")}
                                onNavigate={onNavigate}
                            />
                        ))}
                    </div>
                )}

                {inSpaceArea && space && (
                    <>
                        <Group justify="space-between" wrap="nowrap" pr={2} style={{ marginTop: 14 }}>
                            <div className="nav-section-title" style={{ margin: "0 0 4px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {space.name}
                            </div>
                            {canCreateRoot && (
                                <Tooltip label={ui("Нова сторінка","New page")}>
                                    <ActionIcon size="sm" onClick={() => setCreateOpened(true)} aria-label={ui("Нова сторінка в корені простору","New top-level page")}>
                                        <IconPlus size={14} />
                                    </ActionIcon>
                                </Tooltip>
                            )}
                        </Group>
                        {/* Keyed by space: each space keeps its own expanded nodes for the session. */}
                        <PageTree key={space.id} spaceId={space.id} activePageId={activePageId} onNavigate={onNavigate} scrollRef={scrollRef} />
                        <SidebarDiagrams spaceId={space.id} onNavigate={onNavigate} />
                        <CreatePageModal opened={createOpened} onClose={() => setCreateOpened(false)} spaceId={space.id} parentId={null} />
                    </>
                )}
                <div style={{ height: 16 }} />
            </ScrollArea>

            <div className="sidebar-footer" style={{ padding: "8px 12px 12px" }}>
                <UserMenu />
            </div>
        </div>
    );
}

function UserMenu() {
    const ui=useText();
    const me = useMe();
    const { logout, setMe } = useAuth();
    const [confirmAll, setConfirmAll] = useState(false);
    const [passwordOpened, setPasswordOpened] = useState(false);
    const [busy, setBusy] = useState(false);
    const endSessions = async () => {
        setBusy(true);
        try {
            await api.logoutAll();
            setMe(null);
            navigate("/login", { replace: true });
        } catch (error) {
            notifyError(error, ui("Не вдалося завершити сеанси", "Could not end sessions"));
        } finally {
            setBusy(false);
        }
    };
    const navigate = useNavigate();
    const { setColorScheme } = useMantineColorScheme();
    const isDark = useComputedColorScheme("light") === "dark";

    const initials = me.name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase() ?? "")
        .join("");

    const handleLogout = async () => {
        try {
            await logout();
        } catch {
            // Local session is cleared regardless; the server cookie may already be gone.
        }
        navigate("/login", { replace: true });
    };

    return (
        <>
        <Menu position="top-start" width={248} offset={6}>
            <Menu.Target>
                <UnstyledButton className="workspace-switch" aria-label={ui("Меню користувача","User menu")} data-tour="user-menu">
                    <Group gap={10} wrap="nowrap">
                        <Avatar size={30} radius="xl" variant="gradient" gradient={{ from: "brand.5", to: "violet.6", deg: 135 }}>
                            {initials || <IconUser size={14} />}
                        </Avatar>
                        <div style={{ minWidth: 0, flex: 1 }}>
                            <Text size="sm" fw={600} truncate lh={1.25}>
                                {me.name}
                            </Text>
                            <Text size="xs" c="var(--app-text-faint)" truncate lh={1.25}>
                                {me.isAdmin ? ui("Адміністратор","Administrator") : me.email}
                            </Text>
                        </div>
                        <IconChevronRight size={14} style={{ opacity: 0.45, transform: "rotate(-90deg)" }} />
                    </Group>
                </UnstyledButton>
            </Menu.Target>
            <Menu.Dropdown>
                <Menu.Label>{me.email}</Menu.Label>
                <IdentityButton link />
                <ChangePasswordItem onClick={() => setPasswordOpened(true)} />
                <Menu.Item
                    leftSection={isDark ? <IconSun size={16} /> : <IconMoon size={16} />}
                    onClick={() => setColorScheme(isDark ? "light" : "dark")}
                >
                    {isDark ? ui("Світла тема","Light theme") : ui("Темна тема","Dark theme")}
                </Menu.Item>
                <Menu.Item component={Link} to="/help" leftSection={<IconBook size={16} />}>
                    {ui("Інструкція","Help")}</Menu.Item>
                <Menu.Divider />
                <Menu.Item color="red" leftSection={<IconLogout size={16} />} onClick={handleLogout}>
                    {ui("Вийти","Sign out")}</Menu.Item>
                <Menu.Item color="red" leftSection={<IconLogout size={16} />} onClick={() => setConfirmAll(true)}>
                    {ui("Вийти на всіх пристроях", "Sign out on all devices")}
                </Menu.Item>
            </Menu.Dropdown>
        </Menu>
        <ConfirmModal opened={confirmAll} loading={busy} onClose={() => setConfirmAll(false)} onConfirm={endSessions}
            title={ui("Вийти на всіх пристроях?", "Sign out on all devices?")}
            message={ui("Усі ваші сеанси вікі завершаться, включно з цим. Сеанси Keycloak і токени агентів залишаться активними.", "This ends all your wiki sessions, including this one. Keycloak sessions and agent tokens stay active.")}
            confirmLabel={ui("Вийти всюди", "Sign out everywhere")} />
        <ChangePasswordModal opened={passwordOpened} onClose={() => setPasswordOpened(false)} />
        </>
    );
}

/** Left out where people sign in only through the identity provider: the wiki's password does nothing there. */
function ChangePasswordItem({ onClick }: { onClick: () => void }) {
    const ui = useText();
    if (useIdentityStatus().required) return null;
    return (
        <Menu.Item leftSection={<IconKey size={16} />} onClick={onClick}>
            {ui("Змінити пароль", "Change password")}
        </Menu.Item>
    );
}
