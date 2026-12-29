/**
 * Workspace settings store. Values resolve as `database ?? environment ?? default`. Database rows are cached in
 * memory, so reads are synchronous; the cache is refreshed after every write and re-read every 30 s, which covers
 * several server instances sharing one database. Secrets are encrypted at rest with AES-256-GCM.
 *
 * Consumers:
 * - async code: `const settings = settingsFor(db); await settings.ready; settings.get("ai.answerModel")`.
 * - synchronous code without a database handle (upload checks): `settingValue("content.maxUploadMb")`, which reads
 *   the most recently created store, or the environment and defaults when no store exists.
 * `createSettingsStore` is the entry point for the process (index.ts): it loads the store and makes it the one that
 * `settingsFor` and `settingValue` return for that database.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Db } from "../db.js";
import { type Actor, badRequest, conflict, forbidden } from "../types.js";
import {
    FIELD_BY_KEY,
    FIELDS,
    type FieldDef,
    type Option,
    type Scope,
    type SectionId,
    SECTIONS,
    type SettingKey,
    type SettingValue,
    envValueOf,
    parseFieldValue,
} from "./registry.js";

/** Where a value comes from. */
export type Source = "db" | "env" | "default";

/** One field as the admin form needs it. Secrets carry `set` and `hint` instead of `value`. */
export interface FieldView {
    key: string;
    section: SectionId;
    type: FieldDef["type"];
    label: string;
    help: string;
    scope: Scope;
    source: Source;
    envVar: string | null;
    default: unknown;
    value?: unknown;
    secret?: true;
    set?: boolean;
    /** Last four characters of a secret, prefixed with an ellipsis. Null when the secret is short or not set. */
    hint?: string | null;
    /** A secret is stored but this instance cannot read it (its key does not fit, or the key file is damaged). */
    unreadable?: true;
    options?: readonly Option[];
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    maxLength?: number;
    maxItems?: number;
    placeholder?: string;
    pattern?: string;
    multiline?: true;
}

export interface AdminView {
    sections: { id: SectionId; title: string; fields: FieldView[] }[];
}

export interface SettingsStoreOptions {
    /** Directory for the generated key file (settings.key). Default: the directory of PGLITE_DIR, or ./data. */
    dataDir?: string;
    /** Environment to read. Default: process.env, read on every lookup. */
    env?: NodeJS.ProcessEnv;
    /** Receives short warnings (invalid environment values, unreadable rows). Never receives a secret. */
    log?: (message: string) => void;
}

export interface SettingsStore {
    sealWebhook(conn: Db, id: string, secret: string): Promise<string>;
    openWebhook(id: string, stored: string): string;
    /** Resolves once the database rows are loaded. Async consumers await it before the first read. */
    readonly ready: Promise<void>;
    /** The environment this store reads (variables such as AI_BASE_URL that are not settings themselves). */
    readonly env: NodeJS.ProcessEnv;
    get<K extends SettingKey>(key: K): SettingValue<K>;
    source(key: SettingKey): Source;
    /** Every effective value, secrets included. Server-internal only: never send this to a client. */
    getAll(): Record<string, unknown>;
    /** Values of fields with scope public or client (signed-in users). */
    client(): Record<string, unknown>;
    /** Values of fields with scope public (login screen). Never secrets. */
    public(): Record<string, unknown>;
    adminView(): AdminView;
    /**
     * Validates and writes changes (null resets a field to env/default), then audits them in one transaction.
     * Unknown keys and invalid values are refused before anything is written. Whether a row changes is decided on the
     * stored rows, not on this instance's cache, so a change made on an instance that has not re-read still applies.
     */
    update(actor: Actor, values: Record<string, unknown>): Promise<AdminView>;
    /** Called with the changed keys after a local write or a re-read that found changes. */
    onChange(listener: (changed: string[]) => void): () => void;
    reload(): Promise<void>;
    close(): void;
}

const KEY_FILE = "settings.key";
const REFRESH_MS = 30_000;
const ENC_ALGORITHM = "aes-256-gcm";

interface Envelope {
    alg: typeof ENC_ALGORITHM;
    iv: string;
    tag: string;
    ct: string;
}

interface Change {
    field: FieldDef;
    reset: boolean;
    value?: unknown;
    before: unknown;
    after: unknown;
}

/** One validated entry of an update: a reset (null) or a value. */
interface PlanItem {
    field: FieldDef;
    reset: boolean;
    value?: unknown;
}

/** What a field holds once an update has been decided. `present` false: no row, so environment or default applies. */
interface Decided {
    field: FieldDef;
    present: boolean;
    value?: unknown;
}

interface UpdateOutcome {
    /** Keys whose rows were removed or set, in request order. */
    written: string[];
    decided: Decided[];
}

type UserActor = Extract<Actor, { type: "user" }>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const clone = (value: unknown): unknown => (Array.isArray(value) ? [...value] : value);

/** Built-in default of a field (a fresh copy for lists). */
const defaultOf = (field: FieldDef): unknown => clone(field.default);

const errName = (err: unknown): string => (err instanceof Error ? err.name : "unknown");

function defaultDataDir(env: NodeJS.ProcessEnv): string {
    const pglite = env.PGLITE_DIR?.trim();
    return pglite && pglite !== "memory" ? dirname(pglite) : "./data";
}

/** Strict base64 of exactly 32 bytes. */
function parseKeyText(text: string, source: string): Buffer {
    const trimmed = text.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) throw new Error(`${source}: очікується base64`);
    const key = Buffer.from(trimmed, "base64");
    if (key.length !== 32) throw new Error(`${source}: ключ має бути 32 байти в base64`);
    return key;
}

function encrypt(key: Buffer, plaintext: string): Envelope {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ENC_ALGORITHM, key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return {
        alg: ENC_ALGORITHM,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ct: ct.toString("base64"),
    };
}

function decrypt(key: Buffer, env: Envelope): string {
    const decipher = createDecipheriv(ENC_ALGORITHM, key, Buffer.from(env.iv, "base64"));
    decipher.setAuthTag(Buffer.from(env.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(env.ct, "base64")), decipher.final()]).toString("utf8");
}

function asEnvelope(value: unknown): Envelope | null {
    if (!isRecord(value) || value.alg !== ENC_ALGORITHM) return null;
    if (typeof value.iv !== "string" || typeof value.tag !== "string" || typeof value.ct !== "string") return null;
    return { alg: ENC_ALGORITHM, iv: value.iv, tag: value.tag, ct: value.ct };
}

function canDecrypt(key: Buffer, envelope: Envelope): boolean {
    try {
        decrypt(key, envelope);
        return true;
    } catch {
        return false;
    }
}

/** The last four characters, shown to the admin so a secret can be told apart. Short secrets get no hint. */
const hintOf = (text: string): string | null => (text.length >= 8 ? `…${text.slice(-4)}` : null);

/** The audit form of a value. An address that may carry a token in its path or query keeps its host only. */
function auditValue(field: FieldDef, value: unknown): unknown {
    if (!field.auditHost || typeof value !== "string" || value === "") return value;
    try {
        return new URL(value).host;
    } catch {
        return null;
    }
}

function constraintsOf(field: FieldDef): Partial<FieldView> {
    switch (field.type) {
        case "integer":
            return { min: field.min, max: field.max, step: field.step, unit: field.unit };
        case "number":
            return { min: field.min, max: field.max, step: field.step };
        case "string":
            return { maxLength: field.maxLength, placeholder: field.placeholder, pattern: field.pattern };
        case "text":
            return { maxLength: field.maxLength, multiline: true };
        case "secret":
            return { maxLength: field.maxLength, placeholder: field.placeholder };
        case "list":
            return { maxItems: field.maxItems, maxLength: field.maxLength, pattern: field.pattern, placeholder: field.placeholder };
        case "select":
        case "multiselect":
        case "color":
            return { options: field.options };
        default:
            return {};
    }
}

class SettingsStoreImpl implements SettingsStore {
    readonly ready: Promise<void>;
    readonly env: NodeJS.ProcessEnv;

    /** Database rows by key. Secrets are held decrypted, because every consumer that needs one needs it in clear. */
    private cache = new Map<string, unknown>();
    /** Secrets stored in the database that this instance cannot decrypt. They are not in the cache. */
    private unreadable = new Set<string>();
    /** Bumped by every local write, so a re-read that started before the write never overwrites it. */
    private version = 0;
    private encryptionKey: Buffer | null = null;
    private readonly dataDir: string;
    private readonly log: (message: string) => void;
    private readonly listeners = new Set<(changed: string[]) => void>();
    private readonly warned = new Set<string>();
    private timer: NodeJS.Timeout | undefined;

    constructor(
        private readonly db: Db,
        opts: SettingsStoreOptions,
    ) {
        this.env = opts.env ?? process.env;
        this.dataDir = opts.dataDir ?? defaultDataDir(this.env);
        this.log = opts.log ?? ((message) => console.warn(message));
        const envKey = this.env.SETTINGS_ENCRYPTION_KEY;
        // A malformed configured key stops the start: secrets must never fall back to an unknown key.
        if (envKey && envKey.trim() !== "") this.encryptionKey = parseKeyText(envKey, "SETTINGS_ENCRYPTION_KEY");
        this.ready = this.reload();
        // Only a failed first read is unhandled here; the awaiting caller gets the error from `ready`.
        this.ready.catch(() => undefined);
        this.timer = setInterval(() => {
            this.reload().catch((err) => this.log(`[settings] повторне читання не вдалося: ${errName(err)}`));
        }, REFRESH_MS);
        this.timer.unref();
    }

    get<K extends SettingKey>(key: K): SettingValue<K> {
        return this.resolve(this.fieldFor(key)).value as SettingValue<K>;
    }

    source(key: SettingKey): Source {
        return this.resolve(this.fieldFor(key)).source;
    }

    getAll(): Record<string, unknown> {
        return Object.fromEntries(FIELDS.map((f) => [f.key, this.resolve(f).value]));
    }

    client(): Record<string, unknown> {
        return this.valuesWhere((f) => f.scope === "public" || f.scope === "client");
    }

    public(): Record<string, unknown> {
        return this.valuesWhere((f) => f.scope === "public");
    }

    adminView(): AdminView {
        return {
            sections: SECTIONS.map((section) => ({
                id: section.id,
                title: section.title,
                fields: FIELDS.filter((f) => f.section === section.id).map((f) => this.viewOf(f)),
            })),
        };
    }

    async update(actor: Actor, values: Record<string, unknown>): Promise<AdminView> {
        if (actor.type !== "user" || !actor.isAdmin) throw forbidden();
        if (!isRecord(values)) throw badRequest("Очікується об'єкт «values» зі значеннями налаштувань");

        // Everything is validated before anything is written: one bad value rejects the whole request.
        const plan: PlanItem[] = [];
        for (const [key, raw] of Object.entries(values)) {
            const field = FIELD_BY_KEY.get(key);
            if (!field) throw badRequest(`Невідомий параметр налаштувань: «${key.slice(0, 80)}»`);
            if (raw === null) {
                plan.push({ field, reset: true });
                continue;
            }
            const parsed = parseFieldValue(field, raw);
            if (!parsed.ok) throw badRequest(parsed.message);
            plan.push({ field, reset: false, value: parsed.value });
        }
        if (plan.length === 0) return this.adminView();

        // Which rows change is decided inside the transaction, on the stored rows. This instance's cache can lag behind
        // another instance (it is re-read every 30 s), so a decision taken from it could drop a reset or a set.
        const writer: UserActor = actor;
        const outcome = await this.db.tx((t) => this.applyPlan(t, writer, plan));

        // The commit succeeded (or nothing had to change): this instance's cache now follows the rows.
        this.version++;
        const changed = new Set(outcome.written);
        for (const d of outcome.decided) {
            const key = d.field.key;
            const had = this.cache.has(key);
            const previous = this.cache.get(key);
            if (d.present) this.cache.set(key, d.value);
            else this.cache.delete(key);
            this.unreadable.delete(key);
            // Listeners hear of a write, and of a value this instance held that another instance had already overtaken.
            if (had !== d.present || (d.present && !sameValue(previous, d.value))) changed.add(key);
        }
        if (changed.size > 0) this.emit([...changed]);
        return this.adminView();
    }

    /**
     * Decides and writes one update inside its transaction. The stored rows are read under lock, so every decision rests
     * on what the database holds now: a reset removes a row only when one exists, and a set writes unless the stored row
     * already holds the value. A row this instance cannot apply (an unreadable secret, a value that breaks its rules) is
     * still a row: a reset removes it and a set replaces it. Nothing is audited when no row changes.
     */
    private async applyPlan(t: Db, actor: UserActor, plan: PlanItem[]): Promise<UpdateOutcome> {
        const rows = await t.query<{ key: string; value: unknown }>(
            "SELECT key, value FROM settings WHERE key = ANY($1::text[]) ORDER BY key FOR UPDATE",
            [plan.map((item) => item.field.key)],
        );
        const stored = new Map(rows.map((row) => [row.key, row.value]));

        const changes: Change[] = [];
        const decided: Decided[] = [];
        for (const item of plan) {
            const { field } = item;
            const present = stored.has(field.key);
            // The stored value when this instance can apply it; otherwise the field resolves to environment or default.
            let applied: { value: unknown } | null = null;
            if (present) {
                const decoded = this.decodeRow(field, stored.get(field.key));
                if (decoded.ok) applied = { value: decoded.value };
            }
            const before = applied ? applied.value : this.resolveWithoutDb(field);

            if (item.reset) {
                decided.push({ field, present: false });
                if (present) changes.push({ field, reset: true, before, after: this.resolveWithoutDb(field) });
                continue;
            }
            if (applied && sameValue(applied.value, item.value)) {
                decided.push({ field, present: true, value: applied.value });
                continue;
            }
            decided.push({ field, present: true, value: item.value });
            changes.push({ field, reset: false, value: item.value, before, after: item.value });
        }
        const written = changes.map((c) => c.field.key);
        if (changes.length === 0) return { written, decided };

        // Encryption runs before the first write, so a refused key writes nothing (the transaction is rolled back anyway).
        if (changes.some((c) => !c.reset && c.field.type === "secret")) await this.assertKeyFits(t);
        const writes = changes.map((change) => ({
            change,
            stored: change.reset ? null : change.field.type === "secret" ? this.encryptSecret(change.value as string) : change.value,
        }));

        const from: Record<string, unknown> = {};
        const to: Record<string, unknown> = {};
        for (const c of changes) {
            // Secrets are never recorded, not even their old or new state: only their key names appear in `changed`.
            if (c.field.type === "secret") continue;
            from[c.field.key] = auditValue(c.field, c.before);
            to[c.field.key] = auditValue(c.field, c.after);
        }

        for (const w of writes) {
            if (w.change.reset) {
                await t.query("DELETE FROM settings WHERE key = $1", [w.change.field.key]);
            } else {
                await t.query(
                    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2::jsonb, now(), $3)
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
                    [w.change.field.key, JSON.stringify(w.stored), actor.id],
                );
            }
        }
        await t.query(
            `INSERT INTO audit_log (actor_type, actor_id, token_id, action, resource_type, resource_id, detail)
             VALUES ($1, $2, NULL, 'settings.update', 'settings', NULL, $3::jsonb)`,
            [actor.type, actor.id, JSON.stringify({ changed: written, from, to })],
        );
        return { written, decided };
    }

    onChange(listener: (changed: string[]) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    async reload(): Promise<void> {
        const startVersion = this.version;
        const rows = await this.db.query<{ key: string; value: unknown }>("SELECT key, value FROM settings");
        // A local write happened while reading: its cache is newer than these rows.
        if (startVersion !== this.version) return;
        const next = new Map<string, unknown>();
        const unreadable = new Set<string>();
        for (const row of rows) {
            const field = FIELD_BY_KEY.get(row.key);
            if (!field) continue; // other server state (cursors, markers) shares the table
            const decoded = this.decodeRow(field, row.value);
            if (decoded.ok) {
                next.set(field.key, decoded.value);
            } else {
                if (field.type === "secret") unreadable.add(field.key);
                this.warnOnce(`db:${field.key}`, `[settings] значення «${field.key}» у базі не прочитано: ${decoded.reason}`);
            }
        }
        const changed = [...new Set([...this.cache.keys(), ...next.keys()])].filter((k) => !sameValue(this.cache.get(k), next.get(k)));
        this.cache = next;
        this.unreadable = unreadable;
        if (changed.length > 0) this.emit(changed);
    }

    close(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
        this.listeners.clear();
    }

    // ---- internals ----------------------------------------------------------------------------

    private fieldFor(key: string): FieldDef {
        const field = FIELD_BY_KEY.get(key);
        if (!field) throw new Error(`невідомий параметр налаштувань: ${key}`);
        return field;
    }

    /** Database, then environment, then default. The environment is read here, on every call. */
    private resolve(field: FieldDef): { value: unknown; source: Source } {
        if (this.cache.has(field.key)) return { value: this.cache.get(field.key), source: "db" };
        const fromEnv = this.fromEnv(field);
        if (fromEnv.ok) return { value: fromEnv.value, source: "env" };
        return { value: defaultOf(field), source: "default" };
    }

    /** What the field would be if its database row were gone (used for the audit trail of a reset). */
    private resolveWithoutDb(field: FieldDef): unknown {
        const fromEnv = this.fromEnv(field);
        return fromEnv.ok ? fromEnv.value : defaultOf(field);
    }

    private fromEnv(field: FieldDef): { ok: true; value: unknown } | { ok: false } {
        if (!field.env) return { ok: false };
        const raw = this.env[field.env];
        if (raw === undefined || raw.trim() === "") return { ok: false };
        // An unusable variable is ignored and the default applies. The value itself is never logged (it may be a secret).
        const given = envValueOf(field, raw);
        if (!given.ok) {
            this.warnOnce(`env:${field.key}`, `[settings] змінна ${field.env} не застосована до «${field.key}»: значення некоректне`);
            return { ok: false };
        }
        return given;
    }

    private decodeRow(field: FieldDef, stored: unknown): { ok: true; value: unknown } | { ok: false; reason: string } {
        if (field.type !== "secret") {
            const parsed = parseFieldValue(field, stored);
            return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, reason: "значення не відповідає правилам" };
        }
        const envelope = asEnvelope(stored);
        if (!envelope) return { ok: false, reason: "неочікуваний формат" };
        let key: Buffer | null;
        try {
            key = this.resolveKey(false);
        } catch {
            // A damaged key file makes the secrets unreadable. It must not stop the start: the other settings still load.
            return { ok: false, reason: "файл ключа пошкоджено" };
        }
        if (!key) return { ok: false, reason: "немає ключа шифрування" };
        let plaintext: string;
        try {
            plaintext = decrypt(key, envelope);
        } catch {
            return { ok: false, reason: "ключ не підходить до збережених даних" };
        }
        const parsed = parseFieldValue(field, plaintext);
        return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, reason: "значення не відповідає правилам" };
    }

    async sealWebhook(conn: Db, id: string, secret: string): Promise<string> {
        await this.assertKeyFits(conn);
        return "enc1:" + JSON.stringify(this.encryptSecret(JSON.stringify(["webhook", id, secret])));
    }

    openWebhook(id: string, stored: string): string {
        if (stored.startsWith("whsec_")) return stored; // Старі записи до ротації.
        const key = this.resolveKey(false);
        const envelope = stored.startsWith("enc1:") && asEnvelope(JSON.parse(stored.slice(5)));
        if (key && envelope) {
            const value = JSON.parse(decrypt(key, envelope));
            if (Array.isArray(value) && value[0] === "webhook" && value[1] === id && typeof value[2] === "string") return value[2];
        }
        throw new Error("Не вдалося прочитати ключ підпису webhook");
    }

    private encryptSecret(plaintext: string): Envelope {
        const key = this.resolveKey(true);
        if (!key) throw new Error("ключ шифрування недоступний");
        return encrypt(key, plaintext);
    }

    /**
     * Refuses a secret write that could fork the secrets. Instances share one database, so every stored secret must
     * stay readable with the key this instance writes with. With secrets stored and no key here, a new key is not
     * created: it would be a second key next to the first. Without stored secrets the first key is created as usual.
     * It runs on the write transaction's handle, so the check and the writes see the same rows.
     */
    private async assertKeyFits(conn: Db): Promise<void> {
        const rows = await conn.query<{ key: string; value: unknown }>("SELECT key, value FROM settings");
        const stored: { key: string; envelope: Envelope }[] = [];
        const hooks = await conn.query<{secret: string}>("SELECT secret FROM webhooks WHERE secret LIKE 'enc1:%'");
        for (const hook of hooks) {
            const envelope = asEnvelope(JSON.parse(hook.secret.slice(5)));
            if (!envelope) throw conflict("Пошкоджений ключ webhook");
            stored.push({key: "webhook", envelope});
        }
        for (const row of rows) {
            const field = FIELD_BY_KEY.get(row.key);
            const envelope = field?.type === "secret" ? asEnvelope(row.value) : null;
            if (envelope) stored.push({ key: row.key, envelope });
        }
        let key: Buffer | null;
        try {
            key = this.resolveKey(false);
        } catch {
            throw conflict(`Файл ${KEY_FILE} пошкоджено, тому секрет не записано. Відновіть ключ або задайте SETTINGS_ENCRYPTION_KEY.`);
        }
        if (stored.length === 0) return;
        const names = [...new Set(stored.map((s) => s.key))].join(", ");
        if (!key) {
            throw conflict(
                `Ключ шифрування відсутній (${KEY_FILE}), а збережені секрети (${names}) зашифровані ним. Новий ключ не створено: відновіть ${KEY_FILE} або задайте SETTINGS_ENCRYPTION_KEY.`,
            );
        }
        const misfit = stored.filter((s) => !canDecrypt(key, s.envelope)).map((s) => s.key);
        if (misfit.length > 0) {
            throw conflict(
                `Ключ цього екземпляра не підходить до збережених секретів (${misfit.join(", ")}). Запис відхилено, щоб не створити другий ключ. Задайте на всіх екземплярах один SETTINGS_ENCRYPTION_KEY. Якщо ключ правильний, очистіть пошкоджений секрет і задайте його знову.`,
            );
        }
    }

    /**
     * The encryption key: SETTINGS_ENCRYPTION_KEY, else <dataDir>/settings.key. The file is generated once with mode
     * 0600 and never overwritten. Without `create`, a missing key returns null and secrets stay unreadable. A damaged
     * file throws; read paths catch that, write paths refuse (see assertKeyFits).
     */
    private resolveKey(create: boolean): Buffer | null {
        if (this.encryptionKey) return this.encryptionKey;
        const file = join(this.dataDir, KEY_FILE);
        if (existsSync(file)) {
            this.encryptionKey = parseKeyText(readFileSync(file, "utf8"), KEY_FILE);
            return this.encryptionKey;
        }
        if (!create) return null;
        mkdirSync(this.dataDir, { recursive: true });
        const fresh = randomBytes(32);
        try {
            writeFileSync(file, `${fresh.toString("base64")}\n`, { mode: 0o600, flag: "wx" });
            this.encryptionKey = fresh;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
            // Another process created the file first: use its key.
            this.encryptionKey = parseKeyText(readFileSync(file, "utf8"), KEY_FILE);
        }
        return this.encryptionKey;
    }

    private valuesWhere(include: (field: FieldDef) => boolean): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const field of FIELDS) {
            if (field.type === "secret" || !include(field)) continue;
            out[field.key] = this.resolve(field).value;
        }
        return out;
    }

    private viewOf(field: FieldDef): FieldView {
        const r = this.resolve(field);
        const base: FieldView = {
            key: field.key,
            section: field.section,
            type: field.type,
            label: field.label,
            help: field.help,
            scope: field.scope,
            source: r.source,
            envVar: field.env ?? null,
            default: field.type === "secret" ? null : defaultOf(field),
            ...constraintsOf(field),
        };
        if (field.type === "secret") {
            const text = typeof r.value === "string" ? r.value : "";
            const view: FieldView = { ...base, secret: true, set: text !== "", hint: text === "" ? null : hintOf(text) };
            if (this.unreadable.has(field.key)) view.unreadable = true;
            return view;
        }
        return { ...base, value: r.value };
    }

    private emit(changed: string[]): void {
        for (const listener of this.listeners) {
            try {
                listener(changed);
            } catch (err) {
                this.log(`[settings] слухач змін упав: ${errName(err)}`);
            }
        }
    }

    private warnOnce(key: string, message: string): void {
        if (this.warned.has(key)) return;
        this.warned.add(key);
        this.log(message);
    }
}

// ---------------------------------------------------------------------------
// Accessors
// ---------------------------------------------------------------------------

const stores = new WeakMap<Db, SettingsStoreImpl>();
let active: SettingsStoreImpl | null = null;

function register(db: Db, opts: SettingsStoreOptions): SettingsStoreImpl {
    const store = new SettingsStoreImpl(db, opts);
    stores.set(db, store);
    active = store;
    return store;
}

/**
 * Creates and loads the store for this database and makes it the one that `settingsFor` and `settingValue` return.
 * Call once at start-up (index.ts), with the data directory, before the first request.
 */
export async function createSettingsStore(db: Db, opts: SettingsStoreOptions = {}): Promise<SettingsStore> {
    const store = register(db, opts);
    await store.ready;
    return store;
}

/**
 * The store of this database. A store that was never created is created here with default options (data directory
 * from PGLITE_DIR, environment from process.env). Consumers call it where they need settings; it is the same
 * object for the same database, so nothing has to be passed through function arguments.
 */
export function settingsFor(db: Db): SettingsStore {
    return stores.get(db) ?? register(db, {});
}

/** The most recently created store, or null before any store exists. */
export function activeSettings(): SettingsStore | null {
    return active;
}

/**
 * Synchronous read for code without a database handle. Uses the active store, else the environment and the default
 * (the same precedence minus the database).
 */
export function settingValue<K extends SettingKey>(key: K): SettingValue<K> {
    if (active) return active.get(key);
    const field = FIELD_BY_KEY.get(key);
    if (!field) throw new Error(`невідомий параметр налаштувань: ${key}`);
    return standaloneValue(field, process.env) as SettingValue<K>;
}

function standaloneValue(field: FieldDef, env: NodeJS.ProcessEnv): unknown {
    const raw = field.env ? env[field.env] : undefined;
    if (raw !== undefined && raw.trim() !== "") {
        const given = envValueOf(field, raw);
        if (given.ok) return given.value;
    }
    return defaultOf(field);
}
