/**
 * Confluence people and groups as WikiRazom principals. A person is matched by email: the one Confluence gives, the one
 * the directory export (directory.ts) or the --user-map entry has for the user name, or the user name when it is an
 * email address (Server sites that sign in by email). With --users create a missing person gets an account with a random
 * password nobody knows; they sign in through OIDC or after an admin sets a password. A person the wiki refuses an
 * account (an address outside the allowed domains, say) is reported like one without an account. A disabled account
 * counts as existing and is never recreated. Groups are matched by name and created when missing; Confluence's
 * all-users groups are the built-in "everyone".
 */
import { randomPassword } from "../../auth.js";
import type { Services } from "../../contract.js";
import type { Db } from "../../db.js";
import { normalizeEmail, plausibleEmail } from "../../identity.js";
import { type Actor, AppError } from "../../types.js";
import { type CfUser, type ConfluenceSource, collect } from "./client.js";
import type { ConfluenceDirectory } from "./directory.js";
import { EVERYONE, groupPrincipal, userPrincipal } from "./permissions.js";

export type UserPolicy = "existing" | "create";

/** Confluence groups that hold every signed-in user. */
const ALL_USERS = new Set(["confluence-users", "users"]);
export const isAllUsersGroup = (name: string): boolean => ALL_USERS.has(name.toLowerCase());

const DRY_RUN = "dry-run:";

/** A Confluence person in the report: the user name people know them by, else the Cloud account id or Server user key. */
const personKey = (user: CfUser): string =>
    user.username ? `username:${user.username}` : user.accountId ? `accountId:${user.accountId}` : `userKey:${user.userKey ?? ""}`;

export interface PrincipalOptions {
    db: Db;
    services: Services;
    actor: Actor;
    client: ConfluenceSource;
    users: UserPolicy;
    /** Confluence user name or user key → email. */
    userMap: ReadonlyMap<string, string>;
    directory?: ConfluenceDirectory;
    dryRun: boolean;
}

type Member = { type: "user" | "agent"; id: string };

interface Group {
    id: string;
    /** Every member, agents included, so a change of members keeps them. */
    members: Member[];
}

export class Principals {
    private readonly userIds = new Map<string, string>();
    /** Disabled accounts: matched, so never recreated, but not added to groups (the wiki refuses that). */
    private readonly disabled = new Set<string>();
    private readonly admins = new Set<string>();
    /** Accounts being created, by email, so a person met twice at once gets one. */
    private readonly creating = new Map<string, Promise<string | undefined>>();
    private readonly groups = new Map<string, Group>();
    private readonly memberships = new Map<string, Set<string>>();
    private readonly names = new Map<string, string>([[EVERYONE, "everyone"]]);
    private readonly groupMembers = new Map<string, Promise<CfUser[]>>();
    /** Confluence people who have no WikiRazom account and got none, by report key. */
    readonly unknown = new Set<string>();

    private constructor(private readonly o: PrincipalOptions) {}

    static async load(o: PrincipalOptions): Promise<Principals> {
        const p = new Principals(o);
        for (const user of await o.services.listUsers(o.actor)) {
            p.addUser(user.email, user.id);
            if (user.disabled) p.disabled.add(user.id);
            if (user.isAdmin) p.admins.add(user.id);
        }
        for (const group of await o.services.listGroups(o.actor)) {
            if (!group.isEveryone) p.addGroup(group.name, group.id, group.members.map(({ type, id }) => ({ type, id })));
        }
        return p;
    }

    /** The groups a user belongs to, "everyone" included. */
    groupsOf = (userId: string): Iterable<string> => [...(this.memberships.get(userId) ?? []), "everyone"];

    /** A wiki user as the one acting, for what only they may do (their own favourites). */
    actorOf(id: string): Actor {
        const email = this.names.get(userPrincipal(id)) ?? "";
        return { type: "user", id, name: email, email, isAdmin: this.admins.has(id) };
    }

    /** The email or group name behind a principal key, for the report. */
    nameOf = (key: string): string => this.names.get(key) ?? key;

    /** The WikiRazom user a Confluence person already has; none is created. */
    known(person: CfUser): string | undefined {
        const email = this.emailOf(person);
        return email && this.userIds.get(email);
    }

    /** The WikiRazom user for a Confluence person, created with --users create; undefined when neither works. */
    async user(person: CfUser): Promise<string | undefined> {
        const email = this.emailOf(person);
        const found = email && this.userIds.get(email);
        if (found) return found;
        if (!email || this.o.users !== "create") {
            this.unknown.add(personKey(person));
            return undefined;
        }
        let pending = this.creating.get(email);
        if (!pending) {
            pending = this.create(email, person.displayName?.trim() || email);
            this.creating.set(email, pending);
        }
        const id = await pending;
        if (!id) this.unknown.add(personKey(person));
        return id;
    }

    private async create(email: string, name: string): Promise<string | undefined> {
        try {
            return await this.createPerson(email, name, undefined, false, false);
        } catch (error) {
            if (error instanceof AppError) return undefined;
            throw error;
        }
    }

    /**
     * Every person of the directory as an account, then every group with its members. A new account gets the person's
     * Confluence password (or a random one when the hash is of a kind the wiki cannot check), admin rights when they had
     * them there, and is disabled when they could not sign in. An existing account keeps its password, gains admin rights
     * when the person was a Confluence admin, and is never demoted or disabled.
     */
    async addDirectory(directory: ConfluenceDirectory): Promise<Record<string, number>> {
        const counts: Record<string, number> = {};
        const count = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
        for (const person of directory.people) {
            const id = this.userIds.get(person.email);
            try {
                if (!id) await this.createPerson(person.email, person.name, person.passwordHash, person.admin, person.disabled);
                else if (person.admin && !this.admins.has(id) && !this.o.dryRun) await this.o.services.updateUser(this.o.actor, id, { isAdmin: true });
                count(id ? (person.admin && !this.admins.has(id) ? "made-admin" : "existing") : "created");
                if (!id && !person.passwordHash) count("random-password");
                if (person.admin) this.admins.add(this.userIds.get(person.email)!);
            } catch (error) {
                if (!(error instanceof AppError)) throw error;
                this.unknown.add(`email:${person.email}`);
                count("refused");
            }
        }
        if (directory.merged.length) counts.merged = directory.merged.length;
        if (directory.skipped.length) counts["no-email"] = directory.skipped.length;
        for (const group of directory.groups()) {
            if (isAllUsersGroup(group)) continue;
            try {
                await this.group(group);
            } catch (error) {
                // A name the wiki refuses: the group is left out, so nobody gains access through it.
                if (!(error instanceof AppError)) throw error;
                count("group-refused");
            }
        }
        return counts;
    }

    private async createPerson(email: string, name: string, passwordHash: string | undefined, isAdmin: boolean, disabled: boolean): Promise<string> {
        if (this.o.dryRun) return this.addUser(email, `${DRY_RUN}${email}`);
        const password = passwordHash ? { passwordHash } : { password: randomPassword(this.o.db) };
        // Disabled from the start: an account is never open, even for a moment, to a password it should not take.
        const created = await this.o.services.createUser(this.o.actor, { email, name, isAdmin, disabled, ...password });
        if (disabled) this.disabled.add(created.id);
        return this.addUser(created.email, created.id);
    }

    /** WikiRazom users of a Confluence group's members: a restriction on a group holds for the people in it today. */
    async groupUsers(name: string): Promise<string[]> {
        let members = this.groupMembers.get(name);
        if (!members) {
            members = this.o.directory ? Promise.resolve(this.o.directory.members(name)) : collect(this.o.client.groupMembers(name));
            this.groupMembers.set(name, members);
        }
        const ids = await Promise.all((await members).map((person) => this.user(person)));
        return ids.filter((id): id is string => id !== undefined);
    }

    /** The WikiRazom group for a Confluence group, created when missing, with its members added (none removed). */
    async group(name: string): Promise<string> {
        if (isAllUsersGroup(name)) return EVERYONE;
        const members = await this.groupUsers(name);
        let group = this.groups.get(name.toLowerCase());
        if (!group) {
            const id = this.o.dryRun ? `${DRY_RUN}${name}` : (await this.o.services.createGroup(this.o.actor, { name })).id;
            group = this.addGroup(name, id, []);
        }
        const added = members
            .filter((id) => !this.disabled.has(id) && !group.members.some((m) => m.type === "user" && m.id === id))
            .map((id): Member => ({ type: "user", id }));
        if (added.length && !this.o.dryRun) await this.o.services.setGroupMembers(this.o.actor, group.id, [...group.members, ...added], group.members);
        for (const member of added) this.join(member, group);
        return groupPrincipal(group.id);
    }

    private emailOf(person: CfUser): string | undefined {
        const mapped = [person.username, person.userKey].map((key) => key && (this.o.directory?.emailOf(key) ?? this.o.userMap.get(key))).find(Boolean);
        return plausibleEmail(person.email || mapped || person.username);
    }

    private addUser(email: string, id: string): string {
        this.userIds.set(normalizeEmail(email), id);
        this.names.set(userPrincipal(id), email);
        return id;
    }

    private addGroup(name: string, id: string, members: Member[]): Group {
        const group: Group = { id, members: [] };
        this.groups.set(name.toLowerCase(), group);
        this.names.set(groupPrincipal(id), name);
        for (const member of members) this.join(member, group);
        return group;
    }

    private join(member: Member, group: Group): void {
        group.members.push(member);
        if (member.type !== "user") return;
        const of = this.memberships.get(member.id) ?? new Set<string>();
        of.add(group.id);
        this.memberships.set(member.id, of);
    }
}
