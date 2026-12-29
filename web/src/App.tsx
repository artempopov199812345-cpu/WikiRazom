import { lazy } from "react";
import { Link, Outlet, Navigate, Route, RouterProvider, createBrowserRouter, createRoutesFromElements, useLocation } from "react-router-dom";
import { Button, Center, Group, Loader } from "@mantine/core";
import { IconHome, IconSearch } from "@tabler/icons-react";
import { AuthProvider, useAuth } from "./components/AuthContext";
import { AppLayout } from "./components/AppLayout";
import { AppPage, EmptyState } from "./components/Common";
import { NotFoundIllustration } from "./components/illustrations";
import { requestSearch } from "./hooks/useShortcuts";
import { LoginPage } from "./pages/LoginPage";

// Route pages load on demand so the login bundle stays small (BlockNote is only pulled in by the page views).
const HomePage = lazy(() => import("./pages/HomePage").then((m) => ({ default: m.HomePage })));
const SpacePage = lazy(() => import("./pages/SpacePage").then((m) => ({ default: m.SpacePage })));
const PagePage = lazy(() => import("./pages/PagePage").then((m) => ({ default: m.PagePage })));
const ProposalsPage = lazy(() => import("./pages/ProposalsPage").then((m) => ({ default: m.ProposalsPage })));
const ProposalPage = lazy(() => import("./pages/ProposalPage").then((m) => ({ default: m.ProposalPage })));
const StalePage = lazy(() => import("./pages/StalePage").then((m) => ({ default: m.StalePage })));
const NotificationsPage = lazy(() => import("./pages/NotificationsPage").then((m) => ({ default: m.NotificationsPage })));
const AdminPage = lazy(() => import("./pages/AdminPage").then((m) => ({ default: m.AdminPage })));
const HelpPage = lazy(() => import("./pages/HelpPage").then((m) => ({ default: m.HelpPage })));

// A data router (createBrowserRouter, not BrowserRouter) so that SettingsTab can hold navigation with useBlocker while
// its settings have unsaved changes. Every in-app navigation goes through it: links, shortcuts, palette and Back.
const router = createBrowserRouter(
    createRoutesFromElements(
        <Route element={<AuthRoot />}>
            <Route path="/login" element={<LoginPage />} />
            <Route element={<RequireAuth />}>
                <Route element={<AppLayout />}>
                    <Route index element={<HomePage />} />
                    <Route path="s/:spaceKey" element={<SpacePage />} />
                    <Route path="p/:pageId" element={<PagePage />} />
                    <Route path="proposals" element={<ProposalsPage />} />
                    <Route path="proposals/:proposalId" element={<ProposalPage />} />
                    <Route path="stale" element={<StalePage />} />
                    <Route path="notifications" element={<NotificationsPage />} />
                    <Route path="admin" element={<AdminPage />} />
                    <Route path="help" element={<HelpPage />} />
                    <Route path="*" element={<NotFoundPage />} />
                </Route>
            </Route>
        </Route>,
    ),
);

export function App() {
    return <RouterProvider router={router} />;
}

/** Auth state for every route, the login page included. */
function AuthRoot() {
    return (
        <AuthProvider>
            <Outlet />
        </AuthProvider>
    );
}

function RequireAuth() {
    const { me, loading } = useAuth();
    const location = useLocation();
    if (loading) {
        return (
            <Center h="100vh">
                <Loader />
            </Center>
        );
    }
    if (!me) {
        return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
    }
    return <Outlet />;
}

function NotFoundPage() {
    return (
        <AppPage>
            {/* The art and the title below are not headings; this one is only for screen readers. */}
            <h1 className="sr-only">Сторінку не знайдено</h1>
            <div className="not-found">
                <EmptyState
                    illustration={<NotFoundIllustration size={176} />}
                    title="Такої сторінки немає"
                    description="Посилання могло застаріти, сторінку перенесли чи видалили, або у вас немає до неї доступу. Спробуйте знайти потрібне через пошук."
                    action={
                        <Group gap="xs" justify="center">
                            <Button component={Link} to="/" variant="default" leftSection={<IconHome size={16} />}>
                                На головну
                            </Button>
                            <Button leftSection={<IconSearch size={16} />} onClick={requestSearch}>
                                Знайти
                            </Button>
                        </Group>
                    }
                />
            </div>
        </AppPage>
    );
}
