import { systemLabel } from "../../api";
import { usePreferences } from "../../settings/SettingsProvider";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Group, Text } from "@mantine/core";
import { useBlocker, useSearchParams } from "react-router-dom";
import {
    IconAdjustments,
    IconAlertCircle,
    IconBell,
    IconBuilding,
    IconChevronRight,
    IconCircleCheck,
    IconDatabase,
    IconFileText,
    IconMail,
    IconPalette,
    IconPlayerPlay,
    IconPlug,
    IconSearch,
    IconShieldLock,
    IconSparkles,
    type TablerIcon,
} from "@tabler/icons-react";
import { markSettingsStale, settingsApi } from "../../settings/api";
import type { SettingField, SettingSection, TestKind, TestResult } from "../../settings/types";
import { useAsync } from "../../hooks";
import { describeError } from "../../format";
import { notifyError, notifySuccess } from "../../notify";
import { ConfirmModal, EmptyState, ErrorAlert, LoadingLines, Surface } from "../Common";
import { SearchField } from "./adminUi";
import { MailState } from "./settings/MailState";
import { SettingRow } from "./settings/SettingRow";
import { leavesSettingsTab } from "./settings/leaveGuard";
import {
    CONFIRM_OFF,
    SECTION_TESTS,
    SECTION_TITLES,
    matchesQuery,
    normalizeSections,
    sameValue,
    savedValue,
    settleDraft,
    shownValue,
    validateField,
} from "./settings/fieldUtils";

const SECTION_ICONS: Record<string, TablerIcon> = {
    general: IconBuilding,
    appearance: IconPalette,
    security: IconShieldLock,
    content: IconFileText,
    search: IconSearch,
    ai: IconSparkles,
    mail: IconMail,
    notifications: IconBell,
    integrations: IconPlug,
    data: IconDatabase,
};

const TEST_TITLES: Record<TestKind, string> = {
    ai: "AI",
    smtp: "Пошта",
    telegram: "Telegram",
    webhook: "Webhook",
};

interface TestState {
    pending: boolean;
    result?: TestResult;
}

/** Admin "Налаштування": registry-driven form with search, live checks, unsaved-changes guards and a save bar. */
export function SettingsTab() {
    const {language}=usePreferences();
    const state = useAsync(() => settingsApi.adminSettings(), []);
    const [params, setParams] = useSearchParams();

    /** Pending changes by key. A `null` value means reset (or clear, for secrets) on save. */
    const [draft, setDraft] = useState<Record<string, unknown>>({});
    const [editingSecrets, setEditingSecrets] = useState<string[]>([]);
    const [query, setQuery] = useState("");
    const [saving, setSaving] = useState(false);
    const [tests, setTests] = useState<Partial<Record<TestKind, TestState>>>({});
    const [confirmOff, setConfirmOff] = useState<string | null>(null);

    const sections = useMemo(() => normalizeSections(state.data).map(section=>({
        ...section, title:systemLabel(section.title || SECTION_TITLES[section.id] || section.id),
        fields:section.fields.map(field=>({
            ...field,label:systemLabel(field.label),help:field.help && systemLabel(field.help),
            unit:field.unit && systemLabel(field.unit),placeholder:field.placeholder && systemLabel(field.placeholder),
            options:field.options?.map(option=>({...option,label:systemLabel(option.label),
                description:option.description && systemLabel(option.description)})),
        })),
    })), [state.data,language]);
    const fieldIndex = useMemo(() => {
        const index = new Map<string, { field: SettingField; sectionId: string }>();
        for (const section of sections) {
            for (const field of section.fields) index.set(field.key, { field, sectionId: section.id });
        }
        return index;
    }, [sections]);

    const dirtyCount = Object.keys(draft).length;
    const errors = useMemo(() => {
        const out: Record<string, string> = {};
        for (const key of Object.keys(draft)) {
            const entry = fieldIndex.get(key);
            const message = entry ? validateField(entry.field, draft[key]) : undefined;
            if (message) out[key] = message;
        }
        return out;
    }, [draft, fieldIndex]);
    const errorCount = Object.keys(errors).length;

    const dirtyBySection = useMemo(() => {
        const counts: Record<string, number> = {};
        for (const key of Object.keys(draft)) {
            const sectionId = fieldIndex.get(key)?.sectionId;
            if (sectionId) counts[sectionId] = (counts[sectionId] ?? 0) + 1;
        }
        return counts;
    }, [draft, fieldIndex]);

    const selectedId = params.get("section");
    const current: SettingSection | undefined = sections.find((section) => section.id === selectedId) ?? sections[0];
    const needle = query.trim().toLocaleLowerCase("uk");
    const searching = needle !== "";
    const matches = useMemo(
        () =>
            searching
                ? sections
                      .map((section) => ({ section, fields: section.fields.filter((field) => matchesQuery(field, needle)) }))
                      .filter((group) => group.fields.length > 0)
                : [],
        [sections, needle, searching],
    );
    const matchCount = matches.reduce((total, group) => total + group.fields.length, 0);

    const saveRef = useRef<() => Promise<void>>(async () => undefined);
    /** The request body of the save in flight, and the keys edited since it was sent. Null when no save is running. */
    const inFlight = useRef<{ sent: Record<string, unknown>; touched: Set<string> } | null>(null);

    // Unsaved-changes guard. The router holds every in-app navigation that leaves the settings tab until the admin
    // confirms: links, the g h shortcut, the search palette, browser Back and Forward, and the other admin tabs.
    // The browser covers reload, close and plain links to other pages.
    const dirtyRef = useRef(false);
    useEffect(() => {
        dirtyRef.current = dirtyCount > 0;
    }, [dirtyCount]);
    const blocker = useBlocker(({ currentLocation, nextLocation }) => dirtyRef.current && leavesSettingsTab(currentLocation, nextLocation));

    useEffect(() => {
        if (dirtyCount === 0) return;
        const onBeforeUnload = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        return () => window.removeEventListener("beforeunload", onBeforeUnload);
    }, [dirtyCount]);

    /** An edit made while a save is in flight: the response must not treat that key as if it had not changed. */
    const noteEdit = (key: string) => {
        const flight = inFlight.current;
        if (flight && key in flight.sent) flight.touched.add(key);
    };

    const setFieldValue = (field: SettingField, next: unknown) => {
        noteEdit(field.key);
        setDraft((previous) => {
            const copy = { ...previous };
            if (next !== null && sameValue(next, savedValue(field))) delete copy[field.key];
            else copy[field.key] = next;
            return copy;
        });
    };

    const changeField = (field: SettingField, next: unknown) => {
        // Turning a security switch off needs an explicit confirmation; the change is applied only after it.
        if (CONFIRM_OFF[field.key] && next === false && shownValue(field, draft) === true) {
            setConfirmOff(field.key);
            return;
        }
        setFieldValue(field, next);
    };

    const undo = (key: string) => {
        noteEdit(key);
        setDraft((previous) => {
            const copy = { ...previous };
            delete copy[key];
            return copy;
        });
    };

    const reset = (key: string) => setDraft((previous) => ({ ...previous, [key]: null }));

    const discard = () => {
        setDraft({});
        setEditingSecrets([]);
    };

    const selectSection = (id: string) => {
        setQuery("");
        const next = new URLSearchParams(params);
        next.set("section", id);
        setParams(next, { replace: true });
    };

    const save = async () => {
        if (inFlight.current !== null || dirtyCount === 0 || errorCount > 0) return;
        const flight = { sent: draft, touched: new Set<string>() };
        inFlight.current = flight;
        setSaving(true);
        try {
            const response = await settingsApi.saveAdminSettings(flight.sent);
            if (normalizeSections(response).length > 0) state.setData(response);
            else state.reload();
            // Only the sent values are settled. Edits made while the request was in flight stay pending. fieldIndex is
            // this render's, so savedOf reads what the server held before this save.
            const savedOf = (key: string) => {
                const entry = fieldIndex.get(key);
                return entry ? savedValue(entry.field) : undefined;
            };
            setDraft((previous) => settleDraft(previous, flight.sent, flight.touched, savedOf));
            setEditingSecrets((previous) => previous.filter((key) => !(key in flight.sent) || flight.touched.has(key)));
            notifySuccess("Налаштування збережено");
            // Reloads the client settings in this tab and re-asks the cached AI and dictation status.
            markSettingsStale();
        } catch (error) {
            notifyError(error, "Не вдалося зберегти налаштування");
        } finally {
            inFlight.current = null;
            setSaving(false);
        }
    };
    saveRef.current = save;

    // Ctrl+S (Cmd+S on macOS) saves while this tab is open.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                void saveRef.current();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

    const runTest = async (kind: TestKind) => {
        setTests((previous) => ({ ...previous, [kind]: { pending: true } }));
        let result: TestResult;
        try {
            result = await settingsApi.testSetting(kind);
        } catch (error) {
            result = { ok: false, message: describeError(error) };
        }
        setTests((previous) => ({ ...previous, [kind]: { pending: false, result } }));
    };

    if (state.error !== undefined && state.data === undefined) {
        return <ErrorAlert error={state.error} title="Не вдалося завантажити налаштування" />;
    }
    if (state.loading && state.data === undefined) return <LoadingLines rows={6} />;
    if (sections.length === 0 || !current) {
        return <EmptyState title="Налаштування недоступні" description="Сервер не повернув жодного розділу. Оновіть сторінку." />;
    }

    const titleOf = (section: SettingSection) => section.title || SECTION_TITLES[section.id] || section.id;

    const renderRow = (field: SettingField) => (
        <SettingRow
            key={field.key}
            field={field}
            pending={field.key in draft}
            draft={draft[field.key]}
            value={shownValue(field, draft)}
            error={errors[field.key]}
            secretEditing={editingSecrets.includes(field.key)}
            onChange={(next) => changeField(field, next)}
            onReset={() => reset(field.key)}
            onUndo={() => undo(field.key)}
            onSecretEdit={() => setEditingSecrets((previous) => (previous.includes(field.key) ? previous : [...previous, field.key]))}
            onSecretCancel={() => setEditingSecrets((previous) => previous.filter((key) => key !== field.key))}
        />
    );

    /** A setting by its label, with its section when that is not the open one. */
    const labelOf = (key: string): string => {
        const entry = fieldIndex.get(key);
        const section = sections.find(({ id }) => id === entry?.sectionId);
        if (!entry || !section) return key;
        return section.id === current.id ? entry.field.label : `${entry.field.label} (${titleOf(section)})`;
    };
    const mailSwitch = fieldIndex.get("notifications.mailEnabled")?.field;

    const testButtons = SECTION_TESTS[current.id] ?? [];
    const currentFieldCount = current.fields.length;

    return (
        <div className="settings">
            <p className="settings-lead">
                Значення з бази даних мають пріоритет над змінними середовища. Без власного значення діє середовище або типове значення.
            </p>

            <div className="settings-layout">
                <nav className="settings-nav" aria-label="Розділи налаштувань">
                    <SearchField value={query} onChange={setQuery} placeholder="Пошук налаштувань" label="Пошук налаштувань" />
                    {searching && (
                        <Text size="xs" c="var(--app-text-faint)" className="settings-found" aria-live="polite">
                            Знайдено: {matchCount}
                        </Text>
                    )}
                    <div className="settings-nav-list">
                        {sections.map((section) => {
                            const Icon = SECTION_ICONS[section.id] ?? IconAdjustments;
                            const changed = dirtyBySection[section.id] ?? 0;
                            const active = !searching && section.id === current.id;
                            return (
                                <button
                                    key={section.id}
                                    type="button"
                                    className={`settings-nav-item${active ? " is-active" : ""}`}
                                    aria-current={active ? "true" : undefined}
                                    onClick={() => selectSection(section.id)}
                                >
                                    <span className="settings-nav-icon" aria-hidden>
                                        <Icon size={17} stroke={1.7} />
                                    </span>
                                    <span className="settings-nav-label">{titleOf(section)}</span>
                                    {changed > 0 && (
                                        <span className="settings-nav-changed" aria-label={`Змін: ${changed}`}>
                                            {changed}
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                </nav>

                <div className="settings-main">
                    {searching ? (
                        matches.length === 0 ? (
                            <EmptyState
                                bordered
                                icon={<IconSearch size={24} stroke={1.7} />}
                                title="Нічого не знайдено"
                                description="Спробуйте іншу назву, пояснення або ключ налаштування."
                            />
                        ) : (
                            matches.map((group) => (
                                <section key={group.section.id} className="settings-group">
                                    <button
                                        type="button"
                                        className="settings-group-title"
                                        onClick={() => selectSection(group.section.id)}
                                    >
                                        <span>{titleOf(group.section)}</span>
                                        <IconChevronRight size={14} stroke={1.8} aria-hidden />
                                    </button>
                                    <Surface flush className="settings-surface">
                                        {group.fields.map(renderRow)}
                                    </Surface>
                                </section>
                            ))
                        )
                    ) : (
                        <>
                            <header className="settings-section-head">
                                <div className="settings-section-text">
                                    <h2 className="settings-section-title">{titleOf(current)}</h2>
                                    {current.description && <p className="settings-section-desc">{current.description}</p>}
                                </div>
                                {testButtons.length > 0 && (
                                    <Group gap="xs" className="settings-tests">
                                        {testButtons.map(({ kind, label }) => (
                                            <Button
                                                key={kind}
                                                variant="default"
                                                size="sm"
                                                leftSection={<IconPlayerPlay size={15} stroke={1.8} />}
                                                loading={tests[kind]?.pending === true}
                                                onClick={() => void runTest(kind)}
                                            >
                                                {label}
                                            </Button>
                                        ))}
                                    </Group>
                                )}
                            </header>

                            {testButtons.length > 0 && dirtyCount > 0 && (
                                <Text size="xs" c="var(--app-text-faint)" className="settings-test-hint">
                                    Перевірка використовує збережені значення.
                                </Text>
                            )}
                            {testButtons.map(({ kind }) => {
                                const result = tests[kind]?.result;
                                if (!result) return null;
                                return (
                                    <Alert
                                        key={kind}
                                        color={result.ok ? "green" : "red"}
                                        variant="light"
                                        radius="md"
                                        className="settings-result"
                                        icon={result.ok ? <IconCircleCheck size={18} /> : <IconAlertCircle size={18} />}
                                        title={`${TEST_TITLES[kind]}: ${result.ok ? "перевірку пройдено" : "перевірка не пройшла"}`}
                                    >
                                        {result.message || (result.ok ? "Канал відповідає" : "Канал не відповідає")}
                                    </Alert>
                                );
                            })}

                            {current.id === "mail" && mailSwitch && (
                                <MailState enabled={savedValue(mailSwitch) === true} labelOf={labelOf} after={[state.data, tests.smtp?.result]} />
                            )}

                            {currentFieldCount > 0 ? (
                                <Surface flush className="settings-surface">
                                    {current.fields.map(renderRow)}
                                </Surface>
                            ) : (
                                <EmptyState bordered title="У цьому розділі немає налаштувань" />
                            )}
                        </>
                    )}
                </div>

                {dirtyCount > 0 && (
                    <div className="settings-savebar" role="region" aria-label="Незбережені зміни">
                        <div className="settings-savebar-text">
                            <Text size="sm" fw={600}>
                                Незбережено змін: {dirtyCount}
                            </Text>
                            <Text size="xs" c={errorCount > 0 ? "red" : "var(--app-text-faint)"}>
                                {errorCount > 0 ? "Виправте помилки, щоб зберегти" : "Зміни діють після збереження"}
                            </Text>
                        </div>
                        <Group gap="xs" wrap="nowrap">
                            <Button variant="default" onClick={discard} disabled={saving}>
                                Скасувати
                            </Button>
                            <Button onClick={() => void save()} loading={saving} disabled={errorCount > 0}>
                                Зберегти <span className="kbd-hint settings-kbd">Ctrl S</span>
                            </Button>
                        </Group>
                    </div>
                )}
            </div>

            <ConfirmModal
                opened={confirmOff !== null}
                title={CONFIRM_OFF[confirmOff ?? ""]?.title ?? "Вимкнути налаштування?"}
                message={CONFIRM_OFF[confirmOff ?? ""]?.message ?? "Зміна набуде чинності після збереження."}
                confirmLabel={CONFIRM_OFF[confirmOff ?? ""]?.confirm ?? "Вимкнути"}
                onConfirm={() => {
                    const entry = confirmOff ? fieldIndex.get(confirmOff) : undefined;
                    if (entry) setFieldValue(entry.field, false);
                    setConfirmOff(null);
                }}
                onClose={() => setConfirmOff(null)}
            />

            <ConfirmModal
                opened={blocker.state === "blocked"}
                title="Піти без збереження?"
                message="Незбережені зміни в налаштуваннях буде втрачено."
                confirmLabel="Піти без збереження"
                color="orange"
                onConfirm={() => {
                    if (blocker.state === "blocked") blocker.proceed();
                }}
                onClose={() => {
                    if (blocker.state === "blocked") blocker.reset();
                }}
            />
        </div>
    );
}
