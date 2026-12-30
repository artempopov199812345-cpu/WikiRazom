/**
 * Typed registry of every workspace setting (docs/settings.md). It drives validation (zod schemas are built from it),
 * the environment mapping, the public and client views, and the admin form. Labels and help texts are UI strings
 * and stay in Ukrainian; code comments are in English.
 *
 * Precedence is decided by the store: database value ?? environment variable ?? the default below.
 */
import { z } from "zod";
import { ADDRESS_PATTERN } from "../smtp.js";

export type Scope = "public" | "client" | "admin";

export type SectionId =
    | "general"
    | "appearance"
    | "security"
    | "content"
    | "search"
    | "ai"
    | "voice"
    | "mail"
    | "notifications"
    | "integrations"
    | "google"
    | "data";

export interface Section {
    readonly id: SectionId;
    readonly title: string;
}

export interface Option {
    readonly value: string;
    readonly label: string;
    readonly description?: string;
}

interface FieldBase {
    readonly key: string;
    readonly section: SectionId;
    readonly label: string;
    readonly help: string;
    readonly scope: Scope;
    /** Environment variable that provides the value when no database value is set. */
    readonly env?: string;
    /** Maps the raw environment string to the field value. Returning undefined ignores the variable. */
    readonly envParse?: (raw: string) => unknown;
    /** The audit trail keeps only the host of this address: its path or query may carry a token. */
    readonly auditHost?: true;
}

export interface BooleanField extends FieldBase {
    readonly type: "boolean";
    readonly default: boolean;
}

export interface IntegerField extends FieldBase {
    readonly type: "integer";
    readonly min: number;
    readonly max: number;
    readonly step?: number;
    readonly unit?: string;
    readonly default: number;
}

export interface NumberField extends FieldBase {
    readonly type: "number";
    readonly min: number;
    readonly max: number;
    readonly step?: number;
    readonly default: number;
}

export interface StringField extends FieldBase {
    readonly type: "string";
    readonly maxLength: number;
    readonly placeholder?: string;
    /** Regular expression source; the whole value must match. */
    readonly pattern?: string;
    readonly default: string;
}

export interface TextField extends FieldBase {
    readonly type: "text";
    readonly maxLength: number;
    readonly multiline: true;
    readonly default: string;
}

export interface SelectField extends FieldBase {
    readonly type: "select";
    readonly options: readonly Option[];
    readonly default: string;
}

export interface MultiselectField extends FieldBase {
    readonly type: "multiselect";
    readonly options: readonly Option[];
    readonly default: readonly string[];
}

export interface ListField extends FieldBase {
    readonly type: "list";
    readonly maxItems: number;
    readonly maxLength: number;
    readonly pattern?: string;
    readonly placeholder?: string;
    readonly default: readonly string[];
}

export interface SecretField extends FieldBase {
    readonly type: "secret";
    readonly secret: true;
    /** Kept exactly as given: white space at either end belongs to it. */
    readonly verbatim?: true;
    readonly maxLength: number;
    readonly placeholder?: string;
    readonly default: null;
}

export interface ColorField extends FieldBase {
    readonly type: "color";
    readonly options: readonly Option[];
    readonly default: string;
}

export interface TimezoneField extends FieldBase {
    readonly type: "timezone";
    readonly default: string;
}

export interface TimeField extends FieldBase {
    readonly type: "time";
    readonly default: string;
}

export type FieldDef =
    | BooleanField
    | IntegerField
    | NumberField
    | StringField
    | TextField
    | SelectField
    | MultiselectField
    | ListField
    | SecretField
    | ColorField
    | TimezoneField
    | TimeField;

export type FieldType = FieldDef["type"];

export const SECTIONS = [
    { id: "general", title: "Загальні" },
    { id: "appearance", title: "Вигляд" },
    { id: "security", title: "Безпека і доступ" },
    { id: "content", title: "Контент" },
    { id: "search", title: "Пошук" },
    { id: "ai", title: "AI" },
    { id: "voice", title: "Голос і диктування" },
    { id: "mail", title: "Пошта (необов'язково)" },
    { id: "notifications", title: "Сповіщення і дайджест" },
    { id: "integrations", title: "Інтеграції" },
    { id: "google", title: "Google Drive" },
    { id: "data", title: "Дані та аудит" },
] as const satisfies readonly Section[];

// ---------------------------------------------------------------------------
// Shared option lists
// ---------------------------------------------------------------------------

const ACCENT_OPTIONS = [
    { value: "brand", label: "Фірмовий" },
    { value: "blue", label: "Синій" },
    { value: "indigo", label: "Індиго" },
    { value: "violet", label: "Фіолетовий" },
    { value: "grape", label: "Виноградний" },
    { value: "pink", label: "Рожевий" },
    { value: "red", label: "Червоний" },
    { value: "orange", label: "Помаранчевий" },
    { value: "yellow", label: "Жовтий" },
    { value: "green", label: "Зелений" },
    { value: "teal", label: "Бірюзовий" },
    { value: "cyan", label: "Блакитний" },
] as const satisfies readonly Option[];

/** Models the AI features may use. Anything else is refused (see ai.ts). */
export const AI_MODEL_OPTIONS = [
    { value: "claude-haiku-5-5", label: "Haiku 5.5", description: "найшвидша й найдешевша" },
    { value: "claude-sonnet-5-5", label: "Sonnet 5.5", description: "найкраща якість відповідей" },
] as const satisfies readonly Option[];

export const AI_MODEL_IDS: readonly string[] = AI_MODEL_OPTIONS.map((o) => o.value);

/** Attachment types the upload rules know (must match ALLOWED in attachments.ts; a test checks this). */
export const UPLOAD_TYPE_OPTIONS = [
    { value: "image/png", label: "PNG-зображення" },
    { value: "image/jpeg", label: "JPEG-зображення" },
    { value: "image/gif", label: "GIF-зображення" },
    { value: "image/webp", label: "WebP-зображення" },
    { value: "application/pdf", label: "PDF" },
    { value: "text/plain", label: "Текст (TXT)" },
    { value: "text/csv", label: "Таблиця CSV" },
    {
        value: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        label: "Документ Word (DOCX)",
    },
    { value: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", label: "Таблиця Excel (XLSX)" },
    {
        value: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        label: "Презентація PowerPoint (PPTX)",
    },
    { value: "application/zip", label: "ZIP-архів" },
] as const satisfies readonly Option[];

const WEEKDAY_OPTIONS = [
    { value: "monday", label: "Понеділок" },
    { value: "tuesday", label: "Вівторок" },
    { value: "wednesday", label: "Середа" },
    { value: "thursday", label: "Четвер" },
    { value: "friday", label: "П'ятниця" },
    { value: "saturday", label: "Субота" },
    { value: "sunday", label: "Неділя" },
] as const satisfies readonly Option[];

/** From Monday to Sunday. */
export const WEEKDAY_NAMES: readonly string[] = WEEKDAY_OPTIONS.map((o) => o.value);

const DEFAULT_LOGIN_LEAD = "Запишіть, як працює команда. Колеги знайдуть інструкцію через пошук, а ви зможете перевірити правки перед публікацією.";

const HTTP_URL_PATTERN = "^(https?:\\/\\/\\S+)?$";
const DOMAIN_PATTERN = "^[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$";
// http(s) address without a user name or password: the lookahead refuses an "@" before the first "/" (the authority).
const NO_CREDENTIALS = "(?![^\\/\\s]*@)";
const DIGEST_WEBHOOK_PATTERN = `^(https?:\\/\\/${NO_CREDENTIALS}\\S+)?$`;
const VOICE_BASE_URL_PATTERN = `^https?:\\/\\/${NO_CREDENTIALS}\\S+$`;
const VOICE_LOCAL_URL_PATTERN = `^(https?:\\/\\/${NO_CREDENTIALS}\\S+)?$`;

/** OAuth 2.0 web client ID: "<project number>-<id>.apps.googleusercontent.com". Shared with the check in checks.ts. */
export const GOOGLE_CLIENT_ID_BODY = "[0-9]+-[a-z0-9]+\\.apps\\.googleusercontent\\.com";
export const GOOGLE_CLIENT_ID = new RegExp(`^${GOOGLE_CLIENT_ID_BODY}$`);
/** Optional in the form: an empty client ID means Google is not configured. */
const GOOGLE_CLIENT_ID_PATTERN = `^(${GOOGLE_CLIENT_ID_BODY})?$`;
const GOOGLE_HOSTED_DOMAIN_PATTERN = "^([A-Za-z0-9.-]+\\.[A-Za-z]{2,})?$";
const GOOGLE_APP_ID_PATTERN = "^[0-9]*$";
const NO_WHITESPACE_PATTERN = "^\\S*$";

/** Voice providers. "browser" never reaches the server: the page recognises speech with the Web Speech API. */
export const VOICE_PROVIDER_OPTIONS = [
    { value: "openai", label: "OpenAI" },
    { value: "local", label: "Локальний транскрибатор (OpenAI-сумісний API)" },
    { value: "browser", label: "Браузер (Web Speech API; у Chrome звук обробляє Google)" },
] as const satisfies readonly Option[];

/** Languages of dictation. "auto" leaves the choice to the service. */
export const VOICE_LANGUAGE_OPTIONS = [
    { value: "auto", label: "Авто" },
    { value: "uk", label: "Українська" },
    { value: "en", label: "English" },
    { value: "pl", label: "Polski" },
    { value: "de", label: "Deutsch" },
] as const satisfies readonly Option[];

export const VOICE_LANGUAGE_IDS: readonly string[] = VOICE_LANGUAGE_OPTIONS.map((o) => o.value);

/** Transcription models offered for OpenAI. The local provider takes any model name (voice.localModel). */
const OPENAI_TRANSCRIBE_OPTIONS = [
    { value: "gpt-4o-mini-transcribe", label: "gpt-4o-mini-transcribe", description: "швидка й дешева, типово" },
    { value: "gpt-4o-transcribe", label: "gpt-4o-transcribe", description: "повна версія GPT-4o" },
    { value: "gpt-transcribe", label: "gpt-transcribe", description: "нова модель розпізнавання" },
    { value: "whisper-1", label: "whisper-1", description: "класична модель Whisper" },
] as const satisfies readonly Option[];

/**
 * Every setting. Order inside a section is the order of the admin form. `envParse` covers variables whose format
 * differs from the field (digest day as a number, a studio switch that is "off" only).
 */
export const FIELDS = [
    // ---- general -------------------------------------------------------------------------------
    {
        key: "general.workspaceName",
        section: "general",
        type: "string",
        label: "Назва вікі",
        help: "Показується на сторінці входу, у заголовках і листах.",
        scope: "public",
        maxLength: 80,
        default: "WikiRazom",
    },
    {
        key: "general.tagline",
        section: "general",
        type: "string",
        label: "Гасло",
        help: "Короткий підзаголовок під назвою вікі.",
        scope: "public",
        maxLength: 160,
        default: "База знань команди",
    },
    {
        key: "general.publicUrl",
        section: "general",
        type: "string",
        label: "Публічна адреса",
        help: "Публічна адреса вікі (https://…) для посилань у листах сповіщень і для студії (/studio): адреси проєктів, вебхуки студії, документація для агентів. Для студії зміна діє після перезапуску сервера. Порожньо: localhost, такі посилання для інших не відкриються.",
        scope: "admin",
        env: "PUBLIC_URL",
        maxLength: 300,
        pattern: HTTP_URL_PATTERN,
        placeholder: "https://wiki.example.com",
        default: "",
    },
    {
        // Off by default: a link preview is fetched without a login, so page names are shown only on purpose (link-preview.ts).
        key: "seo.linkPreviewTitles",
        section: "general",
        type: "boolean",
        label: "Назви в прев'ю посилань",
        help: "Показувати назву сторінки й простору в картці-прев'ю посилання. Назви лише того, що бачить будь-який співробітник без окремих прав (група «Всі»); сторінки й простори з обмеженим доступом лишаються з назвою вікі. Будь-хто, хто отримав таке посилання, побачить назву (без вмісту). Вимкнено за замовчуванням.",
        scope: "admin",
        default: false,
    },
    {
        key: "general.language",
        section: "general",
        type: "select",
        label: "Мова інтерфейсу",
        help: "Мова за замовчуванням для користувачів, які не обрали іншу.",
        scope: "client",
        options: [
            { value: "uk", label: "Українська" },
            { value: "en", label: "English · beta" },
        ],
        default: "uk",
    },
    {
        key: "general.timezone",
        section: "general",
        type: "timezone",
        label: "Часовий пояс",
        help: "Поки що не застосовується: розклад дайджесту йде за часовим поясом сервера (APP_TZ у Docker).",
        scope: "client",
        default: "Europe/Kyiv",
    },
    {
        key: "general.dateFormat",
        section: "general",
        type: "select",
        label: "Формат дат",
        help: "Як показувати дати в інтерфейсі.",
        scope: "client",
        options: [
            { value: "long", label: "Довгий", description: "16 жовтня 2026" },
            { value: "short", label: "Короткий", description: "16.10.2026" },
            { value: "iso", label: "ISO", description: "2026-10-16" },
        ],
        default: "long",
    },
    {
        key: "general.weekStart",
        section: "general",
        type: "select",
        label: "Перший день тижня",
        help: "Для календарів і тижневих звітів.",
        scope: "client",
        options: [
            { value: "monday", label: "Понеділок" },
            { value: "sunday", label: "Неділя" },
        ],
        default: "monday",
    },
    {
        key: "general.supportContact",
        section: "general",
        type: "string",
        label: "Контакт підтримки",
        help: "Показується в довідці та порожніх станах. Адреса пошти або посилання.",
        scope: "client",
        maxLength: 200,
        default: "",
    },

    // ---- appearance ----------------------------------------------------------------------------
    {
        key: "appearance.accent",
        section: "appearance",
        type: "color",
        label: "Акцентний колір",
        help: "Колір кнопок, посилань і активних елементів.",
        scope: "client",
        options: ACCENT_OPTIONS,
        default: "brand",
    },
    {
        key: "appearance.colorScheme",
        section: "appearance",
        type: "select",
        label: "Тема за замовчуванням",
        help: "Для користувачів, які ще не обрали тему.",
        scope: "client",
        options: [
            { value: "auto", label: "Як у системі" },
            { value: "light", label: "Світла" },
            { value: "dark", label: "Темна" },
        ],
        default: "auto",
    },
    {
        key: "appearance.density",
        section: "appearance",
        type: "select",
        label: "Щільність",
        help: "Відступи в списках і формах.",
        scope: "client",
        options: [
            { value: "comfortable", label: "Вільна" },
            { value: "compact", label: "Компактна" },
        ],
        default: "comfortable",
    },
    {
        key: "appearance.radius",
        section: "appearance",
        type: "select",
        label: "Заокруглення кутів",
        help: "Радіус кутів карток і кнопок.",
        scope: "client",
        options: [
            { value: "sm", label: "Малі" },
            { value: "md", label: "Середні" },
            { value: "lg", label: "Великі" },
        ],
        default: "md",
    },
    {
        key: "appearance.fontScale",
        section: "appearance",
        type: "integer",
        label: "Розмір тексту",
        help: "Масштаб тексту відносно стандартного.",
        scope: "client",
        min: 90,
        max: 120,
        step: 5,
        unit: "%",
        default: 100,
    },
    {
        key: "appearance.readingWidth",
        section: "appearance",
        type: "integer",
        label: "Ширина тексту для читання",
        help: "Максимальна ширина колонки тексту сторінки.",
        scope: "client",
        min: 640,
        max: 1000,
        step: 20,
        unit: "px",
        default: 760,
    },
    {
        key: "appearance.sidebarWidth",
        section: "appearance",
        type: "integer",
        label: "Ширина бічної панелі",
        help: "Ширина навігації зліва на комп'ютері.",
        scope: "client",
        min: 232,
        max: 360,
        step: 8,
        unit: "px",
        default: 272,
    },
    {
        key: "appearance.showSpaceIcons",
        section: "appearance",
        type: "boolean",
        label: "Іконки просторів",
        help: "Показувати іконку перед назвою простору.",
        scope: "client",
        default: true,
    },
    {
        key: "appearance.showSidebarCounts",
        section: "appearance",
        type: "boolean",
        label: "Лічильники в бічній панелі",
        help: "Кількість сторінок біля просторів.",
        scope: "client",
        default: true,
    },
    {
        key: "appearance.showToc",
        section: "appearance",
        type: "boolean",
        label: "Зміст сторінки",
        help: "Показувати зміст праворуч від тексту.",
        scope: "client",
        default: true,
    },
    {
        key: "appearance.showChildPages",
        section: "appearance",
        type: "boolean",
        label: "Дочірні сторінки",
        help: "Список підсторінок внизу сторінки.",
        scope: "client",
        default: true,
    },
    {
        key: "appearance.showBreadcrumbs",
        section: "appearance",
        type: "boolean",
        label: "Шлях до сторінки",
        help: "Хлібні крихти над заголовком.",
        scope: "client",
        default: true,
    },
    {
        key: "appearance.loginHeadline",
        section: "appearance",
        type: "string",
        label: "Заголовок сторінки входу",
        help: "Головний текст на сторінці входу.",
        scope: "public",
        maxLength: 200,
        default: "Одна вікі для всієї команди",
    },
    {
        key: "appearance.loginLead",
        section: "appearance",
        type: "text",
        label: "Опис на сторінці входу",
        help: "Пояснення під заголовком сторінки входу.",
        scope: "public",
        maxLength: 500,
        multiline: true,
        default: DEFAULT_LOGIN_LEAD,
    },
    {
        key: "appearance.loginShowFeatures",
        section: "appearance",
        type: "boolean",
        label: "Прев'ю інтерфейсу на сторінці входу",
        help: "Показувати поруч із формою входу ескіз інтерфейсу вікі. Вимкнено: лише заголовок і опис.",
        scope: "public",
        default: true,
    },

    // ---- security ------------------------------------------------------------------------------
    {
        key: "security.sessionDays",
        section: "security",
        type: "integer",
        label: "Тривалість сесії",
        help: "Скільки днів сесія дійсна після входу.",
        scope: "admin",
        min: 1,
        max: 365,
        unit: "днів",
        default: 30,
    },
    {
        key: "security.sessionIdleHours",
        section: "security",
        type: "integer",
        label: "Вихід після бездіяльності",
        help: "Завершувати сесію, якщо не було активності. 0 — вимкнено.",
        scope: "admin",
        min: 0,
        max: 720,
        unit: "год",
        default: 0,
    },
    {
        key: "security.loginMaxFailures",
        section: "security",
        type: "integer",
        label: "Невдалих спроб входу до блокування",
        help: "Після стількох помилок входу з однієї адреси вхід на цю пошту з неї тимчасово блокується; з інших адрес людина входить і далі. Помилки з усіх адрес разом блокують обліковий запис, коли їх удесятеро більше.",
        scope: "admin",
        min: 3,
        max: 50,
        default: 10,
    },
    {
        key: "security.loginLockMinutes",
        section: "security",
        type: "integer",
        label: "Тривалість блокування",
        help: "Скільки хвилин триває блокування після невдалих спроб.",
        scope: "admin",
        min: 1,
        max: 1440,
        unit: "хв",
        default: 15,
    },
    {
        key: "security.passwordMinLength",
        section: "security",
        type: "integer",
        label: "Мінімальна довжина пароля",
        help: "Для нових і змінених паролів.",
        scope: "admin",
        min: 8,
        max: 128,
        default: 10,
    },
    {
        key: "security.passwordRequireMixed",
        section: "security",
        type: "boolean",
        label: "Пароль має містити літери і цифри",
        help: "Вимагати одночасно літери й цифри.",
        scope: "admin",
        default: false,
    },
    {
        key: "security.allowedEmailDomains",
        section: "security",
        type: "list",
        label: "Дозволені домени пошти",
        help: "Порожньо: будь-яка адреса. Діє лише для нових користувачів.",
        scope: "admin",
        maxItems: 100,
        maxLength: 253,
        pattern: DOMAIN_PATTERN,
        placeholder: "example.com",
        default: [],
    },
    {
        key: "security.cookieSecure",
        section: "security",
        type: "select",
        label: "Безпечні cookie (Secure)",
        help: "auto: Secure, коли запит іде через HTTPS. Змінна COOKIE_SECURE=1 дає always.",
        scope: "admin",
        env: "COOKIE_SECURE",
        envParse: (raw: string) => (raw.trim() === "1" ? "always" : undefined),
        options: [
            { value: "auto", label: "Авто" },
            { value: "always", label: "Завжди" },
            { value: "never", label: "Ніколи" },
        ],
        default: "auto",
    },
    {
        key: "security.agentsEnabled",
        section: "security",
        type: "boolean",
        label: "Агенти дозволені",
        help: "Вимкнено: усі токени агентів відхиляються.",
        scope: "admin",
        default: true,
    },
    {
        key: "security.mcpEnabled",
        section: "security",
        type: "boolean",
        label: "MCP-інтерфейс увімкнено",
        help: "Інтерфейс для AI-агентів через MCP.",
        scope: "admin",
        default: true,
    },
    {
        key: "security.agentTokenMaxDays",
        section: "security",
        type: "integer",
        label: "Максимальний термін токена агента",
        help: "Довше за цей строк токен не можна створити.",
        scope: "admin",
        min: 1,
        max: 3650,
        unit: "днів",
        default: 365,
    },
    {
        key: "security.agentDefaultMaxLevel",
        section: "security",
        type: "select",
        label: "Рівень доступу агента за замовчуванням",
        help: "Найвищий рівень, який отримує новий токен агента, якщо його не вказано.",
        scope: "admin",
        options: [
            { value: "read", label: "Читання" },
            { value: "comment", label: "Коментарі" },
            { value: "propose", label: "Пропозиції" },
            { value: "edit", label: "Редагування" },
        ],
        default: "propose",
    },

    // ---- content -------------------------------------------------------------------------------
    {
        key: "content.defaultReviewDays",
        section: "content",
        type: "integer",
        label: "Перевірка сторінок за замовчуванням",
        help: "Через скільки днів нагадувати про перевірку нової сторінки. 0 — без циклу перевірки.",
        scope: "admin",
        min: 0,
        max: 3650,
        unit: "днів",
        default: 0,
    },
    {
        key: "content.maxPageKb",
        section: "content",
        type: "integer",
        label: "Максимальний розмір сторінки",
        help: "Розмір тексту однієї сторінки.",
        scope: "admin",
        min: 64,
        max: 4096,
        unit: "КБ",
        default: 1024,
    },
    {
        key: "content.maxTagsPerPage",
        section: "content",
        type: "integer",
        label: "Максимум міток на сторінку",
        help: "Скільки міток можна додати до однієї сторінки.",
        scope: "admin",
        min: 1,
        max: 100,
        default: 20,
    },
    {
        key: "content.commentsEnabled",
        section: "content",
        type: "boolean",
        label: "Коментарі",
        help: "Дозволити коментарі до сторінок.",
        scope: "admin",
        default: true,
    },
    {
        key: "content.acknowledgementsEnabled",
        section: "content",
        type: "boolean",
        label: "Ознайомлення",
        help: "Дозволити редакторам просити читачів підтвердити ознайомлення зі сторінкою. Вимкнено: кнопку сховано, вже дані підтвердження лишаються.",
        scope: "admin",
        default: true,
    },
    {
        key: "content.attachmentsEnabled",
        section: "content",
        type: "boolean",
        label: "Вкладення",
        help: "Вимкнено: нові файли не завантажуються. Вже завантажені файли лишаються доступними.",
        scope: "admin",
        default: true,
    },
    {
        key: "content.maxUploadMb",
        section: "content",
        type: "integer",
        label: "Максимальний розмір файлу",
        help: "Ліміт для одного вкладення.",
        scope: "admin",
        env: "MAX_UPLOAD_MB",
        min: 1,
        max: 200,
        unit: "МБ",
        default: 20,
    },
    {
        key: "content.allowedUploadTypes",
        section: "content",
        type: "multiselect",
        label: "Дозволені типи файлів",
        help: "Файли інших типів відхиляються.",
        scope: "admin",
        options: UPLOAD_TYPE_OPTIONS,
        default: UPLOAD_TYPE_OPTIONS.map((o) => o.value),
    },
    {
        key: "content.proposalsEnabled",
        section: "content",
        type: "boolean",
        label: "Пропозиції змін",
        help: "Дозволити пропозиції змін замість прямого редагування.",
        scope: "admin",
        default: true,
    },
    {
        key: "content.agentsMustPropose",
        section: "content",
        type: "boolean",
        label: "Зміни агентів лише як пропозиції",
        help: "Кожна зміна від агента стає пропозицією, яку має схвалити людина.",
        scope: "admin",
        default: true,
    },
    {
        key: "content.exportEnabled",
        section: "content",
        type: "boolean",
        label: "Експорт сторінок",
        help: "Дозволити експорт сторінок у файли.",
        scope: "admin",
        default: true,
    },
    {
        key: "content.historyLimit",
        section: "content",
        type: "integer",
        label: "Глибина історії версій",
        help: "Скільки останніх версій зберігати. 0 — зберігати всі.",
        scope: "admin",
        min: 0,
        max: 10000,
        default: 0,
    },

    // ---- search --------------------------------------------------------------------------------
    {
        key: "search.stemming",
        section: "search",
        type: "boolean",
        label: "Пошук за формами слів",
        help: "Знаходити слово в усіх відмінках і числах.",
        scope: "admin",
        default: true,
    },
    {
        key: "search.typoTolerance",
        section: "search",
        type: "select",
        label: "Допуск до друкарських помилок",
        help: "Скільки помилок у слові ще дає збіг.",
        scope: "admin",
        options: [
            { value: "off", label: "Вимкнено" },
            { value: "1", label: "1 помилка" },
            { value: "2", label: "До 2 помилок" },
        ],
        default: "1",
    },
    {
        key: "search.layoutFix",
        section: "search",
        type: "boolean",
        label: "Виправляти розкладку клавіатури",
        help: "Запит, набраний в іншій розкладці, шукається як слід.",
        scope: "admin",
        default: true,
    },
    {
        key: "search.translit",
        section: "search",
        type: "boolean",
        label: "Транслітерація запиту",
        help: "Шукати латиницею та кирилицею одночасно.",
        scope: "admin",
        default: true,
    },
    {
        key: "search.resultsLimit",
        section: "search",
        type: "integer",
        label: "Кількість результатів",
        help: "Скільки результатів показувати на один запит.",
        scope: "admin",
        min: 5,
        max: 50,
        default: 20,
    },
    {
        key: "search.snippetLength",
        section: "search",
        type: "integer",
        label: "Довжина фрагмента",
        help: "Скільки символів тексту показувати в результаті.",
        scope: "admin",
        min: 120,
        max: 400,
        unit: "символів",
        default: 240,
    },
    {
        key: "search.titleBoost",
        section: "search",
        type: "integer",
        label: "Вага назви",
        help: "Наскільки збіг у назві важливіший за збіг у тексті.",
        scope: "admin",
        min: 1,
        max: 10,
        default: 4,
    },
    {
        key: "search.recencyBoost",
        section: "search",
        type: "integer",
        label: "Вага свіжості",
        help: "Наскільки нові сторінки піднімаються вгору. 0 — не враховувати.",
        scope: "admin",
        min: 0,
        max: 5,
        default: 1,
    },
    {
        key: "search.includeComments",
        section: "search",
        type: "boolean",
        label: "Шукати в коментарях",
        help: "Включати тексти коментарів у пошук.",
        scope: "admin",
        default: false,
    },
    {
        key: "search.includeAttachmentNames",
        section: "search",
        type: "boolean",
        label: "Шукати в назвах вкладень",
        help: "Включати назви файлів у пошук.",
        scope: "admin",
        default: true,
    },
    {
        key: "search.minQueryLength",
        section: "search",
        type: "integer",
        label: "Мінімальна довжина запиту",
        help: "Короткі запити не виконуються.",
        scope: "admin",
        min: 1,
        max: 3,
        default: 1,
    },

    // ---- ai ------------------------------------------------------------------------------------
    {
        key: "ai.enabled",
        section: "ai",
        type: "boolean",
        label: "AI увімкнено",
        help: "Вимикає AI-асистента для всіх користувачів.",
        scope: "client",
        default: true,
    },
    {
        key: "ai.apiKey",
        section: "ai",
        type: "secret",
        label: "Ключ API Anthropic",
        help: "Зберігається зашифрованим. Ніколи не показується повністю і не передається в браузер.",
        scope: "admin",
        secret: true,
        env: "ANTHROPIC_API_KEY",
        maxLength: 300,
        placeholder: "sk-ant-…",
        default: null,
    },
    {
        key: "ai.answerModel",
        section: "ai",
        type: "select",
        label: "Модель для відповідей",
        help: "Питання до вікі, чат-панель і огляд пропозицій (також для створення чернеток).",
        scope: "admin",
        env: "AI_MODEL",
        options: AI_MODEL_OPTIONS,
        default: "claude-sonnet-5-5",
    },
    {
        key: "ai.pageModel",
        section: "ai",
        type: "select",
        label: "Модель для сторінки",
        help: "Підсумок, пояснення, чек-лист і питання про сторінку.",
        scope: "admin",
        env: "AI_MODEL",
        options: AI_MODEL_OPTIONS,
        default: "claude-sonnet-5-5",
    },
    {
        key: "ai.writeModel",
        section: "ai",
        type: "select",
        label: "Модель для редагування",
        help: "Покращення, скорочення, переклад і продовження тексту в редакторі.",
        scope: "admin",
        env: "AI_FAST_MODEL",
        options: AI_MODEL_OPTIONS,
        default: "claude-haiku-5-5",
    },
    {
        key: "ai.proposalModel",
        section: "ai",
        type: "select",
        label: "Модель для пропозицій",
        help: "Огляд змін у пропозиції.",
        scope: "admin",
        env: "AI_MODEL",
        options: AI_MODEL_OPTIONS,
        default: "claude-sonnet-5-5",
    },
    {
        key: "ai.maxOutputTokens",
        section: "ai",
        type: "integer",
        label: "Максимум токенів відповіді",
        help: "Довжина однієї відповіді. Довші відповіді обриваються.",
        scope: "admin",
        min: 256,
        max: 8192,
        step: 256,
        unit: "токенів",
        default: 2048,
    },
    {
        key: "ai.requestsPerHour",
        section: "ai",
        type: "integer",
        label: "Ліміт запитів на користувача",
        help: "Скільки запитів до AI може зробити один користувач за годину.",
        scope: "admin",
        env: "AI_MAX_REQUESTS_PER_HOUR",
        min: 1,
        max: 2000,
        unit: "на годину",
        default: 120,
    },
    {
        key: "ai.maxContextPages",
        section: "ai",
        type: "integer",
        label: "Сторінок у контексті відповіді",
        help: "Скільки найрелевантніших сторінок передавати моделі для відповіді на питання.",
        scope: "admin",
        min: 1,
        max: 20,
        default: 8,
    },
    {
        key: "ai.answerLanguage",
        section: "ai",
        type: "select",
        label: "Мова відповідей",
        help: "Auto: мова, якою написано запитання.",
        scope: "admin",
        options: [
            { value: "auto", label: "Як у запитанні" },
            { value: "uk", label: "Українська" },
            { value: "en", label: "Англійська" },
        ],
        default: "auto",
    },
    {
        key: "ai.customInstructions",
        section: "ai",
        type: "text",
        label: "Додаткові інструкції",
        help: "Додаються до кожного системного запиту, наприклад тон компанії або терміни, які не можна змінювати.",
        scope: "admin",
        maxLength: 4000,
        multiline: true,
        default: "",
    },
    {
        key: "ai.featurePalette",
        section: "ai",
        type: "boolean",
        label: "Запит з палітри (Ctrl K)",
        help: "Рядок «Запитати WikiRazom AI» у палітрі команд.",
        scope: "client",
        default: true,
    },
    {
        key: "ai.featurePanel",
        section: "ai",
        type: "boolean",
        label: "Панель AI-асистента",
        help: "Бічна панель чату з вікі.",
        scope: "client",
        default: true,
    },
    {
        key: "ai.featurePage",
        section: "ai",
        type: "boolean",
        label: "AI на сторінці",
        help: "Дії «Підсумок», «Пояснити», «Чек-лист», «Що застаріло».",
        scope: "client",
        default: true,
    },
    {
        key: "ai.featureEditor",
        section: "ai",
        type: "boolean",
        label: "AI в редакторі",
        help: "Покращення, переклад і чернетки в редакторі сторінки.",
        scope: "client",
        default: true,
    },
    {
        key: "ai.featureProposals",
        section: "ai",
        type: "boolean",
        label: "AI-огляд пропозицій",
        help: "Картка «AI-огляд змін» на сторінці пропозиції.",
        scope: "client",
        default: true,
    },
    {
        key: "ai.showModelName",
        section: "ai",
        type: "boolean",
        label: "Показувати назву моделі",
        help: "Назва моделі біля відповіді AI.",
        scope: "client",
        default: true,
    },

    // ---- voice ---------------------------------------------------------------------------------
    {
        key: "voice.enabled",
        section: "voice",
        type: "boolean",
        label: "Диктування увімкнено",
        help: "Вимкнено: кнопка диктування зникає, а запити розпізнавання відхиляються.",
        scope: "client",
        default: true,
    },
    {
        key: "voice.provider",
        section: "voice",
        type: "select",
        label: "Сервіс розпізнавання",
        help: "Де мовлення перетворюється на текст. Для «Браузер» звук на сервер вікі не надсилається.",
        scope: "client",
        options: VOICE_PROVIDER_OPTIONS,
        default: "openai",
    },
    {
        key: "voice.openaiApiKey",
        section: "voice",
        type: "secret",
        label: "Ключ API OpenAI",
        help: "Для провайдера OpenAI. Зберігається зашифрованим. Ніколи не показується повністю і не передається в браузер.",
        scope: "admin",
        secret: true,
        env: "OPENAI_API_KEY",
        maxLength: 300,
        placeholder: "sk-…",
        default: null,
    },
    {
        key: "voice.openaiBaseUrl",
        section: "voice",
        type: "string",
        label: "Адреса API OpenAI",
        help: "Базова адреса з шляхом версії. Типово — офіційний сервіс OpenAI.",
        scope: "admin",
        maxLength: 300,
        pattern: VOICE_BASE_URL_PATTERN,
        placeholder: "https://api.openai.com/v1",
        default: "https://api.openai.com/v1",
    },
    {
        key: "voice.openaiModel",
        section: "voice",
        type: "select",
        label: "Модель OpenAI",
        help: "Модель розпізнавання для провайдера OpenAI.",
        scope: "admin",
        options: OPENAI_TRANSCRIBE_OPTIONS,
        default: "gpt-4o-mini-transcribe",
    },
    {
        key: "voice.localUrl",
        section: "voice",
        type: "string",
        label: "Адреса локального транскрибатора",
        help: "Сервіс з ендпоінтом /audio/transcriptions, сумісним з OpenAI (faster-whisper-server, Speaches, whisper.cpp). Приватні адреси дозволені.",
        scope: "admin",
        maxLength: 300,
        pattern: VOICE_LOCAL_URL_PATTERN,
        placeholder: "http://localhost:8000/v1",
        default: "",
    },
    {
        key: "voice.localApiKey",
        section: "voice",
        type: "secret",
        label: "Ключ локального транскрибатора",
        help: "Необов'язково: лише якщо сервіс вимагає авторизації. Зберігається зашифрованим.",
        scope: "admin",
        secret: true,
        maxLength: 300,
        default: null,
    },
    {
        key: "voice.localModel",
        section: "voice",
        type: "string",
        label: "Модель локального транскрибатора",
        help: "Назва моделі, яку знає локальний сервіс.",
        scope: "admin",
        maxLength: 120,
        placeholder: "whisper-1",
        default: "whisper-1",
    },
    {
        key: "voice.language",
        section: "voice",
        type: "select",
        label: "Мова диктування",
        help: "Auto: сервіс визначає мову сам. Підказана мова точніше розпізнає слова.",
        scope: "client",
        options: VOICE_LANGUAGE_OPTIONS,
        default: "uk",
    },
    {
        key: "voice.maxSeconds",
        section: "voice",
        type: "integer",
        label: "Максимальна тривалість запису",
        help: "Запис зупиняється автоматично після цього часу.",
        scope: "client",
        min: 10,
        max: 900,
        unit: "с",
        default: 300,
    },
    {
        key: "voice.aiPolish",
        section: "voice",
        type: "boolean",
        label: "Редагувати розшифровку за допомогою AI",
        help: "Розставляє розділові знаки, прибирає слова-паразити й перетворює проговорені переліки на список. Зміст не змінюється. Потребує ввімкненого AI.",
        scope: "client",
        default: false,
    },
    {
        key: "voice.requestsPerHour",
        section: "voice",
        type: "integer",
        label: "Ліміт диктувань на користувача",
        help: "Скільки запитів розпізнавання може зробити один користувач за годину.",
        scope: "admin",
        min: 1,
        max: 2000,
        unit: "на годину",
        default: 120,
    },
    {
        key: "voice.vocabulary",
        section: "voice",
        type: "text",
        label: "Словник термінів",
        help: "Назви продуктів, людей і проєктів через кому. Сервіс використовує їх як підказку, тож вони розпізнаються точніше.",
        scope: "admin",
        maxLength: 2000,
        multiline: true,
        default: "",
    },

    // ---- mail ----------------------------------------------------------------------------------
    {
        key: "digest.smtpHost",
        section: "mail",
        type: "string",
        label: "SMTP-сервер",
        help: "Адреса поштового сервера для дайджесту й сповіщень.",
        scope: "admin",
        env: "SMTP_HOST",
        maxLength: 255,
        placeholder: "smtp.example.com",
        default: "",
    },
    {
        key: "digest.smtpPort",
        section: "mail",
        type: "integer",
        label: "Порт SMTP",
        help: "Типово 587 (STARTTLS), 465 (TLS) або 25 (без шифрування).",
        scope: "admin",
        env: "SMTP_PORT",
        min: 1,
        max: 65535,
        default: 587,
    },
    {
        key: "digest.smtpTls",
        section: "mail",
        type: "select",
        label: "Шифрування SMTP",
        help: "TLS зазвичай на порту 465, STARTTLS на 587.",
        scope: "admin",
        env: "SMTP_SECURE",
        envParse: (raw: string) => raw.trim().toLowerCase(),
        options: [
            { value: "starttls", label: "STARTTLS" },
            { value: "tls", label: "TLS" },
            { value: "none", label: "Без шифрування" },
        ],
        default: "starttls",
    },
    {
        key: "digest.smtpUser",
        section: "mail",
        type: "string",
        label: "Логін SMTP",
        help: "Лишіть порожнім, якщо сервер не потребує входу.",
        scope: "admin",
        env: "SMTP_USER",
        maxLength: 255,
        default: "",
    },
    {
        key: "digest.smtpPassword",
        section: "mail",
        type: "secret",
        label: "Пароль SMTP",
        help: "Зберігається зашифрованим.",
        scope: "admin",
        secret: true,
        verbatim: true,
        env: "SMTP_PASS",
        maxLength: 500,
        default: null,
    },
    {
        key: "digest.smtpFrom",
        section: "mail",
        type: "string",
        label: "Адреса відправника",
        help: "Від кого приходять листи дайджесту й сповіщень. Порожньо: логін SMTP.",
        scope: "admin",
        env: "SMTP_FROM",
        maxLength: 255,
        default: "",
    },
    {
        key: "notifications.mailEnabled",
        section: "mail",
        type: "boolean",
        label: "Надсилати сповіщення поштою",
        help: "Згадки, відповіді й запити на ознайомлення приходять людям ще й листами; кожен може обрати інше на сторінці сповіщень. Вимкнено: сповіщення є лише у вікі.",
        scope: "admin",
        default: false,
    },

    // ---- notifications -------------------------------------------------------------------------
    {
        key: "digest.enabled",
        section: "notifications",
        type: "boolean",
        label: "Дайджест увімкнено",
        help: "Вимкнено: тижневий дайджест не надсилається жодним каналом.",
        scope: "admin",
        default: true,
    },
    {
        key: "digest.weekday",
        section: "notifications",
        type: "select",
        label: "День дайджесту",
        help: "Коли надсилати тижневий дайджест. Змінна DIGEST_DAY дає число 1–7.",
        scope: "admin",
        env: "DIGEST_DAY",
        envParse: (raw: string) => {
            const n = Number(raw.trim());
            return Number.isInteger(n) && n >= 1 && n <= 7 ? WEEKDAY_NAMES[n - 1] : undefined;
        },
        options: WEEKDAY_OPTIONS,
        default: "monday",
    },
    {
        key: "digest.time",
        section: "notifications",
        type: "time",
        label: "Час дайджесту",
        help: "Година дайджесту за часовим поясом сервера (ГГ:ХВ). Змінна DIGEST_HOUR дає лише годину.",
        scope: "admin",
        env: "DIGEST_HOUR",
        envParse: (raw: string) => {
            const n = Number(raw.trim());
            return Number.isInteger(n) && n >= 0 && n <= 23 ? `${String(n).padStart(2, "0")}:00` : undefined;
        },
        default: "09:00",
    },
    {
        key: "digest.telegramBotToken",
        section: "notifications",
        type: "secret",
        label: "Токен Telegram-бота",
        help: "Токен від @BotFather. Зберігається зашифрованим.",
        scope: "admin",
        secret: true,
        env: "TELEGRAM_BOT_TOKEN",
        maxLength: 200,
        default: null,
    },
    {
        key: "digest.telegramChatId",
        section: "notifications",
        type: "string",
        label: "ID чату Telegram",
        help: "Чат або канал, куди надсилається дайджест.",
        scope: "admin",
        env: "TELEGRAM_CHAT_ID",
        maxLength: 64,
        default: "",
    },
    {
        key: "digest.smtpTo",
        section: "notifications",
        type: "list",
        label: "Адреси одержувачів",
        help: "Кому надсилати дайджест. Поштовий сервер задають у розділі «Пошта».",
        scope: "admin",
        env: "DIGEST_TO",
        maxItems: 500,
        maxLength: 254,
        pattern: ADDRESS_PATTERN,
        placeholder: "team@example.com",
        default: [],
    },
    {
        key: "digest.webhookUrl",
        section: "notifications",
        type: "string",
        label: "Адреса вебхука дайджесту",
        help: "Куди надсилається дайджест як подія. Адреса має починатися з http:// або https:// і не містити логіна й пароля.",
        scope: "admin",
        env: "DIGEST_WEBHOOK_URL",
        envParse: (raw: string) => (URL.canParse(raw) ? new URL(raw).toString() : undefined),
        auditHost: true,
        maxLength: 2000,
        pattern: DIGEST_WEBHOOK_PATTERN,
        placeholder: "https://hooks.example.com/…",
        default: "",
    },

    // ---- integrations --------------------------------------------------------------------------
    {
        key: "webhooks.enabled",
        section: "integrations",
        type: "boolean",
        label: "Вихідні вебхуки увімкнено",
        help: "Вимкнено: події не надсилаються жодному вебхуку.",
        scope: "admin",
        default: true,
    },
    {
        key: "webhooks.timeoutSeconds",
        section: "integrations",
        type: "integer",
        label: "Час очікування вебхука",
        help: "Скільки чекати відповіді від адреси вебхука.",
        scope: "admin",
        min: 1,
        max: 60,
        unit: "с",
        default: 10,
    },
    {
        key: "webhooks.maxAttempts",
        section: "integrations",
        type: "integer",
        label: "Спроб доставки",
        help: "Скільки разів намагатися доставити подію. Між спробами пауза зростає.",
        scope: "admin",
        min: 1,
        max: 20,
        default: 4,
    },
    {
        key: "studio.enabled",
        section: "integrations",
        type: "boolean",
        label: "Студія схем",
        help: "Вимкнено: приховує розділ схем. Серверна частина лишається такою, як налаштована при запуску.",
        scope: "client",
        env: "STUDIO",
        envParse: (raw: string) => (raw.trim().toLowerCase() === "off" ? false : undefined),
        default: true,
    },

    // ---- google --------------------------------------------------------------------------------
    // Client-scoped: the browser needs these to run the Google sign-in and the file picker. Values are not secrets
    // by design (see docs/google.md); only administrators can change them.
    {
        key: "google.enabled",
        section: "google",
        type: "boolean",
        label: "Google Drive і Google Docs",
        help: "Увімкнено: доступний імпорт файлів і папок із Google Drive та вбудовування посилань Google. Вимкнено: кнопки імпорту приховано, а браузер не завантажує сценаріїв і кадрів Google. Для роботи потрібні Client ID і ключ API нижче.",
        scope: "client",
        default: false,
    },
    {
        key: "google.clientId",
        section: "google",
        type: "string",
        label: "OAuth 2.0 Client ID",
        help: "Google Cloud Console: «API і сервіси» → «Облікові дані» → «Створити облікові дані» → «Ідентифікатор клієнта OAuth» (тип «Веб-додаток»). Скопіюйте значення виду 123456789-abc….apps.googleusercontent.com. У полі «Авторизовані джерела JavaScript» додайте адресу цієї вікі. Порожньо: вхід у Google вимкнено.",
        scope: "client",
        maxLength: 200,
        pattern: GOOGLE_CLIENT_ID_PATTERN,
        placeholder: "123456789-abc….apps.googleusercontent.com",
        default: "",
    },
    {
        key: "google.apiKey",
        section: "google",
        type: "string",
        label: "Ключ API для браузера",
        help: "Google Cloud Console: «API і сервіси» → «Облікові дані» → «Створити облікові дані» → «Ключ API». Обмежте ключ: «Обмеження для веб-сайтів» — адреса цієї вікі; «Обмеження для API» — Google Picker API, Google Drive API і Google Sheets API (їх треба увімкнути в «Бібліотеці API»). Ключ потрібен браузеру, тому він не є таємницею; змінювати його може лише адміністратор.",
        scope: "client",
        maxLength: 200,
        pattern: NO_WHITESPACE_PATTERN,
        placeholder: "AIza…",
        default: "",
    },
    {
        key: "google.appId",
        section: "google",
        type: "string",
        label: "Номер проєкту Google Cloud",
        help: "Google Cloud Console: на головній сторінці вибраного проєкту, поле «Номер проєкту» (лише цифри). Передається вибирачу файлів Google Picker як App ID.",
        scope: "client",
        maxLength: 40,
        pattern: GOOGLE_APP_ID_PATTERN,
        placeholder: "123456789012",
        default: "",
    },
    {
        key: "google.hostedDomain",
        section: "google",
        type: "string",
        label: "Домен Google Workspace",
        help: "Необов'язково, наприклад example.org. Підказує Google, який обліковий запис пропонувати під час входу (параметр hd). Це лише підказка: вхід у вікі цим полем не перевіряється. Порожньо: будь-який обліковий запис Google.",
        scope: "client",
        maxLength: 253,
        pattern: GOOGLE_HOSTED_DOMAIN_PATTERN,
        placeholder: "example.org",
        default: "",
    },
    {
        key: "google.allowFolderImport",
        section: "google",
        type: "boolean",
        label: "Імпорт цілих папок",
        help: "Дозволити вибір папок Google Drive: вміст папки переноситься деревом сторінок, а файли стають вкладеннями. Вимкнено: імпортуються лише окремі документи, таблиці та файли.",
        scope: "client",
        default: true,
    },
    {
        key: "google.maxFilesPerImport",
        section: "google",
        type: "integer",
        label: "Файлів за один імпорт",
        help: "Скільки файлів максимум переносить один імпорт папки. Файли понад цей ліміт не імпортуються.",
        scope: "client",
        min: 1,
        max: 500,
        unit: "файлів",
        default: 100,
    },

    // ---- data ----------------------------------------------------------------------------------
    {
        key: "audit.retentionDays",
        section: "data",
        type: "integer",
        label: "Зберігати журнал дій",
        help: "Старші записи журналу видаляються щодня. 0 — зберігати завжди.",
        scope: "admin",
        min: 0,
        max: 3650,
        unit: "днів",
        default: 0,
    },
    {
        key: "data.trashRetentionDays",
        section: "data",
        type: "integer",
        label: "Зберігати видалені сторінки",
        help: "Видалені сторінки остаточно знищуються після цього строку. 0 — не знищувати.",
        scope: "admin",
        min: 0,
        max: 3650,
        unit: "днів",
        default: 30,
    },
] as const satisfies readonly FieldDef[];

export type SettingKey = (typeof FIELDS)[number]["key"];

/** TypeScript type of a field's value. Secrets are string or null (null = not set). */
export type ValueOfField<F> = F extends { readonly type: "boolean" }
    ? boolean
    : F extends { readonly type: "integer" | "number" }
      ? number
      : F extends { readonly type: "multiselect" | "list" }
        ? string[]
        : F extends { readonly type: "secret" }
          ? string | null
          : string;

export type SettingValue<K extends SettingKey> = ValueOfField<Extract<(typeof FIELDS)[number], { readonly key: K }>>;

/** Field definitions by key. The registry is the single source; this map is only for lookups. */
export const FIELD_BY_KEY: ReadonlyMap<string, FieldDef> = new Map(
    FIELDS.map((f): [string, FieldDef] => [f.key, f]),
);

export const fieldOf = (key: string): FieldDef | undefined => FIELD_BY_KEY.get(key);

export function sectionTitle(id: SectionId): string {
    return SECTIONS.find((s) => s.id === id)?.title ?? id;
}

// ---------------------------------------------------------------------------
// Validation (zod schemas generated from the registry)
// ---------------------------------------------------------------------------

export type ParseResult = { ok: true; value: unknown } | { ok: false; message: string };

const schemaCache = new Map<string, z.ZodType>();

/** A value of a field, accepted as its stored form: `value` is normalized (trimmed, de-duplicated). */
export function parseFieldValue(field: FieldDef, raw: unknown): ParseResult {
    const result = schemaFor(field).safeParse(raw);
    if (result.success) return { ok: true, value: result.data };
    const issue = result.error.issues[0];
    return { ok: false, message: `Поле «${field.label}»: ${explain(field, issue?.code)}` };
}

function schemaFor(field: FieldDef): z.ZodType {
    const cached = schemaCache.get(field.key);
    if (cached) return cached;
    const schema = buildSchema(field);
    schemaCache.set(field.key, schema);
    return schema;
}

function buildSchema(field: FieldDef): z.ZodType {
    switch (field.type) {
        case "boolean":
            return z.boolean();
        case "integer":
            return z
                .number()
                .int()
                .min(field.min)
                .max(field.max)
                .refine((v) => onStep(v, field.min, field.step ?? 1));
        case "number":
            return z
                .number()
                .finite()
                .min(field.min)
                .max(field.max)
                .refine((v) => onStep(v, field.min, field.step ?? 0));
        case "string": {
            const s = z.string().trim().max(field.maxLength);
            return field.pattern ? s.regex(new RegExp(field.pattern)) : s;
        }
        case "text":
            return z.string().trim().max(field.maxLength);
        case "select":
        case "color":
            return z.enum(optionValues(field.options));
        case "multiselect":
            return z
                .array(z.enum(optionValues(field.options)))
                .max(field.options.length)
                .transform((values) => [...new Set(values)]);
        case "list": {
            const item = z.string().trim().min(1).max(field.maxLength);
            const items = field.pattern ? item.regex(new RegExp(field.pattern)) : item;
            return z.array(items).max(field.maxItems);
        }
        case "secret":
            return (field.verbatim ? z.string() : z.string().trim()).min(1).max(field.maxLength);
        case "timezone":
            return z.string().trim().refine(isTimeZone);
        case "time":
            return z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
    }
}

const optionValues = (options: readonly Option[]): [string, ...string[]] => {
    const values = options.map((o) => o.value);
    if (values.length === 0) throw new Error("у полі немає варіантів");
    return values as [string, ...string[]];
};

/** True when (value - min) is a whole number of steps. */
function onStep(value: number, min: number, step: number): boolean {
    if (!(step > 0)) return true;
    const k = (value - min) / step;
    return Math.abs(k - Math.round(k)) < 1e-9;
}

export function isTimeZone(value: string): boolean {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
        return true;
    } catch {
        return false;
    }
}

function explain(field: FieldDef, code: string | undefined): string {
    switch (field.type) {
        case "boolean":
            return "має бути так або ні";
        case "integer":
            return code === "custom"
                ? `має бути з кроком ${field.step ?? 1}`
                : `має бути цілим числом від ${field.min} до ${field.max}`;
        case "number":
            return code === "custom" ? `має бути з кроком ${field.step}` : `має бути числом від ${field.min} до ${field.max}`;
        case "select":
        case "color":
        case "multiselect":
            return "оберіть значення зі списку";
        case "list":
            return code === "too_big" ? `не більше ${field.maxItems} елементів` : "мають бути коректними значеннями";
        case "secret":
            return code === "too_small" ? "не може бути порожнім" : `не довше ${field.maxLength} символів`;
        case "timezone":
            return "некоректний часовий пояс";
        case "time":
            return "має бути час у форматі ГГ:ХВ";
        case "string":
        case "text":
            return code === "too_big" ? `не довше ${field.maxLength} символів` : "має неправильний формат або тип";
    }
}

// ---------------------------------------------------------------------------
// Environment mapping
// ---------------------------------------------------------------------------

/**
 * Converts a raw environment string to the field value. Returns undefined when the variable is empty or unusable;
 * the caller then falls through to the default. Validation is the caller's job (see store.ts).
 */
function parseEnvValue(field: FieldDef, raw: string): unknown {
    if (field.envParse) return field.envParse(raw);
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    if (field.type === "secret" && field.verbatim) return raw;
    switch (field.type) {
        case "boolean": {
            const v = trimmed.toLowerCase();
            if (["1", "true", "yes", "on"].includes(v)) return true;
            if (["0", "false", "no", "off"].includes(v)) return false;
            return undefined;
        }
        case "integer":
        case "number": {
            const n = Number(trimmed);
            return Number.isFinite(n) ? n : undefined;
        }
        case "list":
        case "multiselect":
            return trimmed
                .split(",")
                .map((s) => s.trim())
                .filter((s) => s !== "");
        default:
            return trimmed;
    }
}

/** The value a variable gives its field; not `ok` when the variable is unusable or the field's rules refuse it. */
export function envValueOf(field: FieldDef, raw: string): { ok: true; value: unknown } | { ok: false } {
    const parsed = parseEnvValue(field, raw);
    const checked = parsed === undefined ? undefined : parseFieldValue(field, parsed);
    return checked?.ok ? { ok: true, value: checked.value } : { ok: false };
}

/** Whether an allowed-value list contains the given value (for consumers that filter by options). */
export const isOption = (field: FieldDef, value: string): boolean =>
    "options" in field && field.options.some((o) => o.value === value);
