/**
 * A Confluence Server/DC user directory exported from its database (the query is in docs/import-confluence.md): people
 * with their password hashes, group members, and global and space permissions, one JSON object per line. It gives what
 * the REST API keeps from anyone but a space admin: the email behind a user name, space permissions, and passwords, so
 * people sign in to the wiki with the ones they had.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isPasswordHash } from "../../auth.js";
import { plausibleEmail } from "../../identity.js";
import type { CfSpacePermissionSet, CfUser } from "./client.js";
import { parseSignatureBlock, type SignatureBlock } from "./signatures.js";

const line = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("user"),
        username: z.string(),
        userKey: z.string(),
        email: z.string().nullable(),
        name: z.string().nullable(),
        // Crowd keeps flags as "T"/"F" on every database.
        active: z.enum(["T", "F"]),
        credential: z.string().nullable(),
        /** ISO date and time of the last sign-in, so two accounts sharing an email are told apart. */
        lastLogin: z.string().nullable(),
    }),
    z.object({ kind: z.literal("member"), group: z.string(), username: z.string() }),
    z.object({ kind: z.literal("favourite"), username: z.string(), pageId: z.string() }),
    z.object({ kind: z.literal("watch"), username: z.string(), pageId: z.string().nullable(), space: z.string().nullable() }),
    z.object({ kind: z.literal("signature"), value: z.string() }),
    z.object({ kind: z.literal("permission"), space: z.string().nullable(), type: z.string(), group: z.string().nullable(), username: z.string().nullable() }),
]);
type Line = z.infer<typeof line>;
type UserLine = Extract<Line, { kind: "user" }>;
type PermissionLine = Extract<Line, { kind: "permission" }>;

/** The lines of a database export, each checked against `schema`; blank ones are skipped. */
export function parseJsonLines<T>(text: string, schema: z.ZodType<T>): T[] {
    return text.split(/\r?\n/).flatMap((raw, index) => {
        if (!raw.trim()) return [];
        const parsed = schema.safeParse(JSON.parse(raw));
        if (!parsed.success) throw new Error(`Рядок ${index + 1} вивантаження: ${parsed.error.issues[0]?.message ?? "невідомий формат"}`);
        return [parsed.data];
    });
}

const ADMIN_PERMISSIONS = new Set(["ADMINISTRATECONFLUENCE", "SYSTEMADMINISTRATOR"]);
const USE_PERMISSION = "USECONFLUENCE";

/** A person of the directory: the Confluence accounts that share one email, as one. */
export interface DirectoryPerson {
    email: string;
    name: string;
    /** The hash of the account used last, when it is one the wiki can check; else the person gets a random password. */
    passwordHash: string | undefined;
    /** Confluence administrator (directly or through a group). */
    admin: boolean;
    /** Every account deactivated, or none allowed to use Confluence. */
    disabled: boolean;
}

export class ConfluenceDirectory {
    readonly people: DirectoryPerson[] = [];
    /** Emails that more than one Confluence account had. */
    readonly merged: string[] = [];
    /** Confluence user names without a usable email. */
    readonly skipped: string[] = [];
    /** User name or user key, lowercase → email. */
    private readonly emails = new Map<string, string>();
    private readonly groupMembers = new Map<string, { name: string; usernames: string[] }>();
    private readonly permissions: PermissionLine[] = [];
    /** Pages people marked as favourite in Confluence. */
    readonly favourites: { username: string; pageId: string }[] = [];
    /** Pages and whole spaces people watch in Confluence. */
    readonly watches: { username: string; pageId: string | null; space: string | null }[] = [];
    /** Signature blocks of the Digital Signature app; records it cannot read are counted, not kept. */
    readonly signatures: SignatureBlock[] = [];
    unreadableSignatures = 0;

    static async read(file: string): Promise<ConfluenceDirectory> {
        return ConfluenceDirectory.parse(await readFile(file, "utf8"));
    }

    static parse(text: string): ConfluenceDirectory {
        return new ConfluenceDirectory(parseJsonLines(text, line));
    }

    private constructor(lines: Line[]) {
        const users: UserLine[] = [];
        for (const item of lines) {
            if (item.kind === "user") users.push(item);
            else if (item.kind === "permission") this.permissions.push(item);
            else if (item.kind === "favourite") this.favourites.push(item);
            else if (item.kind === "watch") this.watches.push(item);
            else if (item.kind === "signature") this.addSignature(item.value);
            else {
                const group = this.groupMembers.get(item.group.toLowerCase()) ?? { name: item.group, usernames: [] };
                group.usernames.push(item.username);
                this.groupMembers.set(item.group.toLowerCase(), group);
            }
        }
        const groupsOf = new Map<string, string[]>();
        for (const group of this.groupMembers.values()) {
            for (const username of group.usernames) groupsOf.set(username.toLowerCase(), [...(groupsOf.get(username.toLowerCase()) ?? []), group.name.toLowerCase()]);
        }
        const holds = (types: (type: string) => boolean) => {
            const global = this.permissions.filter((p) => p.space === null && types(p.type));
            const groups = new Set(global.flatMap((p) => (p.group ? [p.group.toLowerCase()] : [])));
            const people = new Set(global.flatMap((p) => (p.username ? [p.username.toLowerCase()] : [])));
            return (username: string) => people.has(username.toLowerCase()) || (groupsOf.get(username.toLowerCase()) ?? []).some((g) => groups.has(g));
        };
        const isAdmin = holds((type) => ADMIN_PERMISSIONS.has(type));
        // An administrator may always sign in; an export without the use permission (a partial query) leaves it to the accounts' own flag.
        const mayUse = this.permissions.some((p) => p.space === null && p.type === USE_PERMISSION) ? holds((type) => type === USE_PERMISSION || ADMIN_PERMISSIONS.has(type)) : () => true;

        const byEmail = new Map<string, UserLine[]>();
        for (const user of users) {
            const email = plausibleEmail(user.email);
            if (!email) {
                this.skipped.push(user.username);
                continue;
            }
            this.emails.set(user.username.toLowerCase(), email);
            this.emails.set(user.userKey.toLowerCase(), email);
            byEmail.set(email, [...(byEmail.get(email) ?? []), user]);
        }
        for (const [email, accounts] of byEmail) {
            const usable = (user: UserLine) => user.active === "T" && mayUse(user.username);
            // The account to keep: one that may sign in, then the one used last.
            const [main] = [...accounts].sort((a, b) => Number(usable(b)) - Number(usable(a)) || (b.lastLogin ?? "").localeCompare(a.lastLogin ?? ""));
            if (accounts.length > 1) this.merged.push(email);
            this.people.push({
                email,
                name: main.name?.trim() || email,
                passwordHash: main.credential && isPasswordHash(main.credential) ? main.credential : undefined,
                // Rights of an account nobody can sign in with any more are not carried over.
                admin: accounts.some((user) => usable(user) && isAdmin(user.username)),
                disabled: !accounts.some(usable),
            });
        }
    }

    /** The email of a Confluence user name or user key. */
    emailOf(nameOrKey: string): string | undefined {
        return this.emails.get(nameOrKey.toLowerCase());
    }

    /** Names of the groups that have members. */
    private addSignature(value: string): void {
        try {
            this.signatures.push(parseSignatureBlock(value));
        } catch {
            this.unreadableSignatures++;
        }
    }

    groups(): string[] {
        return [...this.groupMembers.values()].map((group) => group.name);
    }

    /** A group's members as the REST API would list them. */
    members(group: string): CfUser[] {
        return (this.groupMembers.get(group.toLowerCase())?.usernames ?? []).map((username) => ({ username, email: this.emailOf(username) }));
    }

    /** A space's permissions as JSON-RPC getSpacePermissionSets gives them. */
    spacePermissions(spaceKey: string): CfSpacePermissionSet[] {
        const sets = new Map<string, CfSpacePermissionSet>();
        for (const p of this.permissions) {
            if (p.space !== spaceKey) continue;
            const set = sets.get(p.type) ?? { type: p.type, spacePermissions: [] };
            set.spacePermissions.push({ type: p.type, groupName: p.group ?? undefined, userName: p.username ?? undefined });
            sets.set(p.type, set);
        }
        return [...sets.values()];
    }
}
