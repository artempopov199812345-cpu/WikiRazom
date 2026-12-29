import { useEffect } from "react";
import { Link, useLocation, useMatch, useNavigate, useOutlet } from "react-router-dom";
import { ActionIcon, AppShell, Burger, Group, Text, UnstyledButton } from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import { IconSearch } from "@tabler/icons-react";
import { BrandMark } from "./BrandMark";
import { SkipLink } from "./SkipLink";
import { Sidebar } from "./Sidebar";
import { MobileNav } from "./MobileNav";
import { SearchModal } from "./SearchModal";
import { ShortcutsModal } from "./ShortcutsModal";
import { OnboardingHost } from "./onboarding/OnboardingHost";
import { SpaceProvider } from "./SpaceContext";
import { AppPage, LoadingLines } from "./Common";
import { NoticeBell } from "./notices/NoticeBell";
import { useUnreadPolling } from "../notices";
import { AiPanelProvider } from "../ai";
import { QuickPreferences } from "../settings/QuickPreferences";
import { usePreferences, useSettings } from "../settings/SettingsProvider";
import { EDIT_PAGE_EVENT, useShortcuts } from "../hooks/useShortcuts";
import { useEdgeSwipe } from "../hooks/useEdgeSwipe";
import { useReadingFontSize } from "../hooks/useReadingFontSize";
import { FOCUS_MODE_EVENT, resetFocusPreference, useFocusModeActive } from "../hooks/useFocusMode";
import { PageTransition } from "../motion/PageTransition";
import { GoogleImportHost } from "../google/GoogleImportHost";
import { RouteErrorBoundary } from "./RouteErrorBoundary";

export function AppLayout() {
    const { settings } = useSettings();
    const { density }=usePreferences();
    const navigate = useNavigate();
    const [navOpened, navHandlers] = useDisclosure(false);
    const [searchOpened, searchHandlers] = useDisclosure(false);
    const [helpOpened, helpHandlers] = useDisclosure(false);
    const isMobile = useMediaQuery("(max-width: 56.24em)") ?? false;
    const location = useLocation();
    const pageMatch = useMatch("/p/:pageId");
    // The matched child route as an element. PageTransition keeps the outgoing page's element while it fades out.
    const outlet = useOutlet();

    const { close: closeNav } = navHandlers;
    const { open: openSearch, close: closeSearch } = searchHandlers;
    const { open: openHelp, close: closeHelp } = helpHandlers;

    // Collapse the mobile drawer after navigating.
    useEffect(() => {
        closeNav();
    }, [location.pathname, closeNav]);

    // Focus mode is a choice kept across pages, and it ends on any screen that is not a page.
    const onPage = pageMatch !== null;
    useEffect(() => {
        if (!onPage) resetFocusPreference();
    }, [onPage]);
    const focusActive = useFocusModeActive();

    // Registered once for the whole signed-in app: "/" and Ctrl/Cmd+K search, "g h" home, "e" edit, "f" focus, "?" help.
    useShortcuts({
        onSearch: openSearch,
        onHelp: openHelp,
        onHome: () => navigate("/"),
        onEdit: () => {
            if (pageMatch) window.dispatchEvent(new CustomEvent(EDIT_PAGE_EVENT, { detail: { pageId: pageMatch.params.pageId } }));
        },
        onFocusMode: () => {
            if (pageMatch) window.dispatchEvent(new CustomEvent(FOCUS_MODE_EVENT));
        },
    });

    // Touch screens up to the navbar breakpoint: an edge swipe opens the sidebar panel, a swipe left closes it.
    const touchNarrow = useMediaQuery("(max-width: 56.24em) and (pointer: coarse)") ?? false;
    useEdgeSwipe({ enabled: touchNarrow, open: navOpened, onOpen: navHandlers.open, onClose: navHandlers.close });
    // Applies the saved article text size here, so a page opened straight from a link already has it.
    useReadingFontSize();
    useUnreadPolling();

    return (
        <SpaceProvider>
            <AiPanelProvider>
                <SkipLink />
                <AppShell
                    header={{ height: 52, collapsed: !isMobile }}
                    navbar={{ width: density==="compact"?Math.min(240,settings.appearance.sidebarWidth):settings.appearance.sidebarWidth, breakpoint: "56.25em", collapsed: { mobile: !navOpened, desktop: focusActive } }}
                    padding={0}
                >
                    <AppShell.Header inert={!isMobile} className="app-mobile-header">
                        <Group h="100%" px="sm" justify="space-between" wrap="nowrap">
                            <Group gap="xs" wrap="nowrap" style={{minWidth:0,flex:1}}>
                                <Burger
                                    opened={navOpened}
                                    onClick={navHandlers.toggle}
                                    size="sm"
                                    aria-label="Меню"
                                    aria-expanded={navOpened}
                                />
                                <UnstyledButton component={Link} to="/" style={{minWidth:0}} aria-label="На головну">
                                    <Group gap={8} wrap="nowrap">
                                        <BrandMark size={26} />
                                        <Text fw={700} truncate className="brand-title">
                                            {settings.general.workspaceName}
                                        </Text>
                                    </Group>
                                </UnstyledButton>
                            </Group>
                            {isMobile && <NoticeBell asLink />}
                            {isMobile && <QuickPreferences/>}
                            <ActionIcon size="lg" onClick={openSearch} aria-label="Пошук" data-tour="search-header">
                                <IconSearch size={18} />
                            </ActionIcon>
                        </Group>
                    </AppShell.Header>

                    {/* An aside, not a nav: the sidebar holds its own navigation landmarks (Sidebar, page tree), and a
                        nav around them would be a second, unnamed one. */}
                    <AppShell.Navbar inert={isMobile && !navOpened} component="aside" aria-label="Бічна панель" className="app-navbar" p={0}>
                        <Sidebar onNavigate={closeNav} onSearch={openSearch} />
                    </AppShell.Navbar>

                    {/* The skip link targets this element; tabIndex -1 lets it take focus without joining the Tab order. */}
                    <AppShell.Main id="main-content" tabIndex={-1} className="app-shell-main">
                        {/* Outside PageTransition: a caught error unmounts it (its cleanup clears the progress bar), and the shell stays up. */}
                        <RouteErrorBoundary resetKey={location.key}>
                            <PageTransition
                                routeKey={location.pathname}
                                fallback={
                                    <AppPage>
                                        <LoadingLines rows={6} />
                                    </AppPage>
                                }
                            >
                                {outlet}
                            </PageTransition>
                        </RouteErrorBoundary>
                    </AppShell.Main>

                    <SearchModal opened={searchOpened} onClose={closeSearch} onShortcuts={openHelp} />
                    <GoogleImportHost />
                    <OnboardingHost />
                    <ShortcutsModal opened={helpOpened} onClose={closeHelp} />
                    <MobileNav panelOpened={navOpened} onOpenPanel={navHandlers.open} onClosePanel={closeNav} onSearch={openSearch} />
                </AppShell>
            </AiPanelProvider>
        </SpaceProvider>
    );
}
