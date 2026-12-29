import "./settings/initialLanguage";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";
import { Notifications } from "@mantine/notifications";
import { NavigationProgress } from "@mantine/nprogress";
// Self-hosted variable fonts with Cyrillic subsets: one typeface on every OS, no external font CDN.
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "@mantine/nprogress/styles.css";
import "./styles.css";
import "./styles/home.css";
import "./styles/home-fixes.css";
import "./styles/page.css";
import "./styles/tables.css";
import "./styles/kpi.css";
import "./styles/page-footer.css";
import "./styles/admin.css";
import "./styles/ai.css";
import "./styles/settings.css";
import "./styles/illustrations.css";
import "./styles/brand.css";
import "./styles/agents.css";
import "./styles/mobile.css";
import "./styles/covers.css";
import "./styles/palette.css";
import "./styles/breadcrumbs.css";
import "./styles/comment-anchors.css";
import "./styles/reading.css";
import "./styles/print.css";
import "./styles/space.css";
import "./styles/onboarding.css";
import "./styles/proposal-list.css";
import "./styles/notices.css";
import "./styles/workspace.css";
import "./styles/a11y.css"; // last: accessibility overrides win over the feature stylesheets
// editor.css is not imported here: it ships with the editor chunk (BlockEditor, PagePage) so the login screen does not wait for it.
import { App } from "./App";
import { SettingsProvider } from "./settings/SettingsProvider";
import { ThemeBridge } from "./settings/ThemeBridge";

const container = document.getElementById("root");
if (!container) throw new Error("Element #root not found");

createRoot(container).render(
    <StrictMode>
        {/* reducedMotion="user": motion's transform and layout animations stop when the OS asks for less motion. */}
        <MotionConfig reducedMotion="user">
            <SettingsProvider>
                <ThemeBridge>
                    {/* 2px brand bar across the top of the viewport. Mantine gives it its max layer (z-index 9999), so it sits above the rest. */}
                    <NavigationProgress color="brand" size={2} />
                    <Notifications position="top-right" />
                    <App />
                </ThemeBridge>
            </SettingsProvider>
        </MotionConfig>
    </StrictMode>,
);
