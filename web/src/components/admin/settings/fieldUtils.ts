import type { SettingField, SettingSection, SettingSource, TestKind } from "../../../settings/types";

/** AI model choices are shown as cards: the select fields whose key ends in "Model". */
export function isModelField(field: SettingField): boolean {
    return field.type === "select" && field.key.endsWith("Model") && (field.options?.length ?? 0) > 0;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

const FALLBACK_TIMEZONES = ["UTC", "Europe/Kyiv", "Europe/Warsaw", "Europe/London", "Europe/Berlin", "America/New_York", "Asia/Tokyo"];

/** Registry default for general.timezone (server/src/settings/registry.ts). */
const DEFAULT_TIMEZONE = "Europe/Kyiv";

/** Every IANA zone the browser knows; a short list when the runtime cannot enumerate them. */
export function timezoneOptions(): string[] {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    try {
        const zones = intl.supportedValuesOf?.("timeZone");
        return zones && zones.length > 0 ? zones : FALLBACK_TIMEZONES;
    } catch {
        return FALLBACK_TIMEZONES;
    }
}

/**
 * Options for the timezone select. A Select shows nothing for a value missing from its data, and browsers name some
 * zones differently (Europe/Kiev vs Europe/Kyiv), so the default and the current value are always added.
 */
export function timezoneChoices(zones: string[], current: string): string[] {
    const all = new Set(zones);
    all.add(DEFAULT_TIMEZONE);
    if (current) all.add(current);
    return [...all].sort((a, b) => a.localeCompare(b));
}

/** Plain text of a value for inputs; anything unexpected becomes an empty string. */
export function asText(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number") return String(value);
    return "";
}

export function asList(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** The value the server holds right now (db, env or default). */
export function savedValue(field: SettingField): unknown {
    return field.value !== undefined ? field.value : field.default;
}

/** Value shown in the control: the draft when there is one, the saved value otherwise. A pending reset shows the default. */
export function shownValue(field: SettingField, draft: Record<string, unknown>): unknown {
    if (field.key in draft) {
        const pending = draft[field.key];
        return pending === null ? field.default : pending;
    }
    return savedValue(field);
}

export function sameValue(a: unknown, b: unknown): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The draft once a save of `sent` has been stored. The server now holds the sent values, so a sent entry still equal to
 * its sent value is done. A sent key the user edited while the request was in flight (`touched`) and whose entry is gone
 * was reverted to its saved value: that revert was never saved, so it goes back in as a pending change. Any other entry
 * that differs from what was sent is an edit made in flight and stays pending.
 */
export function settleDraft(
    draft: Record<string, unknown>,
    sent: Record<string, unknown>,
    touched: ReadonlySet<string>,
    savedOf: (key: string) => unknown,
): Record<string, unknown> {
    const next = { ...draft };
    for (const key of Object.keys(sent)) {
        if (key in next) {
            if (sameValue(next[key], sent[key])) delete next[key];
        } else if (touched.has(key)) {
            const saved = savedOf(key);
            // `null` is the reset marker, and `undefined` means no readable value (write-only secrets): neither can be restored.
            if (saved !== undefined && saved !== null) next[key] = saved;
        }
    }
    return next;
}

/** Returns an error message in Ukrainian, or undefined when the value is acceptable. `null` means reset and is always valid. */
export function validateField(field: SettingField, value: unknown): string | undefined {
    if (value === null) return undefined;
    const unit = field.unit ? ` ${field.unit}` : "";

    const range = (number: number): string | undefined => {
        if (field.min !== undefined && number < field.min) return `Не менше ${field.min}${unit}`;
        if (field.max !== undefined && number > field.max) return `Не більше ${field.max}${unit}`;
        return undefined;
    };

    switch (field.type) {
        case "boolean":
            return typeof value === "boolean" ? undefined : "Некоректне значення";
        case "integer":
            if (typeof value !== "number" || !Number.isInteger(value)) return "Введіть ціле число";
            return range(value);
        case "number":
            if (typeof value !== "number" || !Number.isFinite(value)) return "Введіть число";
            return range(value);
        case "string":
        case "text":
            if (typeof value !== "string") return "Некоректне значення";
            if (field.maxLength !== undefined && value.length > field.maxLength) return `Не більше ${field.maxLength} символів`;
            return undefined;
        case "list":
            if (!Array.isArray(value)) return "Некоректне значення";
            if (field.max !== undefined && value.length > field.max) return `Не більше ${field.max} елементів`;
            return undefined;
        case "multiselect":
            return Array.isArray(value) ? undefined : "Некоректне значення";
        case "select":
        case "color":
            if (typeof value !== "string") return "Оберіть значення";
            if (field.options && field.options.length > 0 && !field.options.some((option) => option.value === value)) {
                return "Оберіть значення зі списку";
            }
            return undefined;
        case "timezone":
            return typeof value === "string" && value.trim() !== "" ? undefined : "Оберіть часовий пояс";
        case "time":
            return typeof value === "string" && TIME_PATTERN.test(value) ? undefined : "Вкажіть час у форматі ГГ:ХХ";
        case "secret":
            return typeof value === "string" && value.trim() !== "" ? undefined : "Введіть значення або натисніть «Очистити»";
        default:
            return undefined;
    }
}

/** Sections and fields from the registry; entries without an id or key are skipped, so a partial payload still renders. */
export function normalizeSections(data: unknown): SettingSection[] {
    if (!data || typeof data !== "object") return [];
    const raw = (data as { sections?: unknown }).sections;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((item): SettingSection[] => {
        if (!item || typeof item !== "object") return [];
        const section = item as Partial<SettingSection>;
        if (typeof section.id !== "string" || !Array.isArray(section.fields)) return [];
        const fields = section.fields.filter(
            (field): field is SettingField => !!field && typeof field === "object" && typeof (field as SettingField).key === "string",
        );
        return [
            {
                id: section.id,
                title: typeof section.title === "string" ? section.title : "",
                icon: section.icon,
                description: typeof section.description === "string" ? section.description : undefined,
                fields,
            },
        ];
    });
}

/** Search across label, help text and the technical key; the needle is already lower-cased. */
export function matchesQuery(field: SettingField, needle: string): boolean {
    return [field.label, field.help ?? "", field.key].some((part) => part.toLocaleLowerCase("uk").includes(needle));
}

export const SOURCE_LABELS: Record<SettingSource, string> = {
    db: "БД",
    env: "env",
    default: "типово",
};

export const SOURCE_COLORS: Record<SettingSource, string> = {
    db: "brand",
    env: "cyan",
    default: "gray",
};

export function sourceOf(field: SettingField): SettingSource {
    const source = field.source;
    return source === "db" || source === "env" || source === "default" ? source : "default";
}

/** Fallback titles when the registry sends none. */
export const SECTION_TITLES: Record<string, string> = {
    general: "Загальні",
    appearance: "Вигляд",
    security: "Безпека і доступ",
    content: "Контент",
    search: "Пошук",
    ai: "AI",
    mail: "Пошта (необов'язково)",
    notifications: "Сповіщення і дайджест",
    integrations: "Інтеграції",
    data: "Дані та аудит",
};

/** Live checks per section: the button calls POST /api/admin/settings/test/:kind. */
export const SECTION_TESTS: Record<string, { kind: TestKind; label: string }[]> = {
    ai: [{ kind: "ai", label: "Перевірити AI" }],
    mail: [{ kind: "smtp", label: "Надіслати тестовий лист мені" }],
    notifications: [
        { kind: "telegram", label: "Перевірити Telegram" },
        { kind: "webhook", label: "Перевірити webhook" },
    ],
};

/** Security-sensitive switches: turning them off asks for confirmation first. */
export const CONFIRM_OFF: Record<string, { title: string; message: string; confirm: string }> = {
    "security.agentsEnabled": {
        title: "Вимкнути доступ агентів?",
        message: "Усі токени агентів перестануть працювати після збереження. Увімкнути їх знову можна в будь-який момент.",
        confirm: "Вимкнути агентів",
    },
    "security.mcpEnabled": {
        title: "Вимкнути MCP?",
        message: "Інструменти MCP перестануть відповідати для всіх підключених агентів після збереження.",
        confirm: "Вимкнути MCP",
    },
};
