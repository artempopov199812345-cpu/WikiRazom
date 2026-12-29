-- WikiRazom schema (PostgreSQL / PGlite compatible)
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    disabled BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- First-login tour (web/src/components/onboarding): when the person finished or skipped it. NULL until then.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tour_seen_at TIMESTAMPTZ;
-- Which notifications also go to the person's mail (server/src/notifications.ts).
ALTER TABLE users ADD COLUMN IF NOT EXISTS mail_notifications TEXT NOT NULL DEFAULT 'personal' CHECK (mail_notifications IN ('off', 'personal', 'all'));

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Last activity, for security.sessionIdleHours. Written at most once a minute, and only while the limit is on.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    created_by TEXT REFERENCES users(id),
    disabled BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Agent tokens: scope narrows the agent, never widens it.
CREATE TABLE IF NOT EXISTS agent_tokens (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    space_ids JSONB,            -- null = all spaces the agent can see
    page_ids JSONB,             -- null = no page restriction; ids are subtree roots
    max_level TEXT NOT NULL DEFAULT 'read',
    tools JSONB,                -- null = all tools allowed by max_level
    expires_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    created_by TEXT REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    is_everyone BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- members: users or agents. The "everyone" group is implicit for humans only.
CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    member_type TEXT NOT NULL CHECK (member_type IN ('user', 'agent')),
    member_id TEXT NOT NULL,
    PRIMARY KEY (group_id, member_type, member_id)
);

CREATE TABLE IF NOT EXISTS spaces (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    archived_at TIMESTAMPTZ
);
-- Space cover: a preset key from COVER_PRESETS (server/src/content/covers.ts), or '' for none.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS cover TEXT NOT NULL DEFAULT '';
-- Showcase pins ("Почніть тут"): an ordered JSON array of up to 6 page ids of this space. A page deleted or moved later is
-- dropped when the list is read (services.ts), so the stored array is never rewritten by the database itself.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS pinned_page_ids JSONB NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS pages (
    id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    content_md TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    position INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published')),
    owner_id TEXT REFERENCES users(id),
    tags JSONB NOT NULL DEFAULT '[]',
    review_interval_days INTEGER,
    verified_at TIMESTAMPTZ,
    verified_by TEXT,
    created_by_type TEXT NOT NULL DEFAULT 'user',
    created_by_id TEXT,
    updated_by_type TEXT NOT NULL DEFAULT 'user',
    updated_by_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pages_space_idx ON pages(space_id);
CREATE INDEX IF NOT EXISTS pages_parent_idx ON pages(parent_id);
CREATE INDEX IF NOT EXISTS pages_title_trgm ON pages USING gin (title gin_trgm_ops);
-- Page icon (one emoji, or '') and cover (a preset key, or ''). Changing them writes no revision (services.ts updatePage).
ALTER TABLE pages ADD COLUMN IF NOT EXISTS icon TEXT NOT NULL DEFAULT '';
ALTER TABLE pages ADD COLUMN IF NOT EXISTS cover TEXT NOT NULL DEFAULT '';
-- pages_fts indexed the whole body, but no query reads it: search uses search_tsv and title_tsv below. Dropping it on every
-- start also removes it from databases created while it existed (db.ts runs this file on each start).
DROP INDEX IF EXISTS pages_fts;

-- Search (server/src/search): stems of each page, written by services.ts on every change and backfilled by db.ts for rows
-- that predate them (search_stems IS NULL). The GIN indexes sit on the stored tsvectors generated from the stems.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS search_stems TEXT;
ALTER TABLE pages ADD COLUMN IF NOT EXISTS title_stems TEXT;
-- Search indexing runs after the write commits (search/indexer.ts). search_indexed_at holds the updated_at the stems were
-- computed from; a page where it differs from updated_at is stale and the periodic sweep re-indexes it. Rows indexed
-- synchronously before this column existed are stamped once here (idempotent: only NULL stamps with stems are touched).
ALTER TABLE pages ADD COLUMN IF NOT EXISTS search_indexed_at TIMESTAMPTZ;
UPDATE pages SET search_indexed_at = updated_at WHERE search_indexed_at IS NULL AND search_stems IS NOT NULL;
-- The tsvectors are generated (stored) from the stems, so a search never parses the text of a row again.
ALTER TABLE pages ADD COLUMN IF NOT EXISTS search_tsv tsvector GENERATED ALWAYS AS (strip(to_tsvector('simple', coalesce(search_stems, '')))) STORED;
ALTER TABLE pages ADD COLUMN IF NOT EXISTS title_tsv tsvector GENERATED ALWAYS AS (strip(to_tsvector('simple', coalesce(title_stems, '')))) STORED;
CREATE INDEX IF NOT EXISTS pages_search_gin ON pages USING gin (search_tsv);
CREATE INDEX IF NOT EXISTS pages_title_stems_gin ON pages USING gin (title_tsv);

-- Typo dictionary: one row per normalized word of the wiki, with its stem and a count of the writes that contained it.
-- Trigram indexes serve "did you mean" (term) and prefix matches of stems (stem).
CREATE TABLE IF NOT EXISTS search_terms (
    term TEXT PRIMARY KEY,
    stem TEXT NOT NULL,
    freq INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS search_terms_trgm ON search_terms USING gin (term gin_trgm_ops);
CREATE INDEX IF NOT EXISTS search_terms_stem_idx ON search_terms (stem);
CREATE INDEX IF NOT EXISTS search_terms_stem_trgm ON search_terms USING gin (stem gin_trgm_ops);

CREATE TABLE IF NOT EXISTS revisions (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    content_md TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    actor_type TEXT NOT NULL,
    actor_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (page_id, version)
);

-- Permission grants on a space or a page (page grants inherit down the tree).
-- level 'none' is an explicit deny.
CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY,
    resource_type TEXT NOT NULL CHECK (resource_type IN ('space', 'page')),
    resource_id TEXT NOT NULL,
    principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'agent', 'group')),
    principal_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('none', 'read', 'comment', 'propose', 'edit', 'admin')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (resource_type, resource_id, principal_type, principal_id)
);
CREATE INDEX IF NOT EXISTS grants_resource_idx ON grants(resource_type, resource_id);

-- Change proposals ("pull requests for docs").
CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('edit', 'create')),
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES pages(id) ON DELETE SET NULL,
    base_version INTEGER,
    title TEXT NOT NULL,
    content_md TEXT NOT NULL,
    rationale TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected', 'withdrawn')),
    author_type TEXT NOT NULL,
    author_id TEXT,
    reviewed_by TEXT,
    review_note TEXT NOT NULL DEFAULT '',
    reviewed_at TIMESTAMPTZ,
    result_page_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proposals_status_idx ON proposals(status);
-- true when the author set the title explicitly; an implicit title never overrides a title changed since the base.
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS title_explicit BOOLEAN NOT NULL DEFAULT FALSE;
-- Lines added and removed by the change, counted once when written (proposal-stats.ts). NULL: not counted (too large,
-- or the proposal predates the columns; the list fills old open ones lazily).
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS added_lines INTEGER;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS removed_lines INTEGER;

CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    author_type TEXT NOT NULL,
    author_id TEXT,
    resolved BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Inline anchor: the block a comment sits on and the quoted text. Both stay NULL for a comment without an anchor; the block
-- is NULL when an agent quotes text without naming a block.
ALTER TABLE comments ADD COLUMN IF NOT EXISTS anchor_block_id TEXT;
ALTER TABLE comments ADD COLUMN IF NOT EXISTS anchor_quote TEXT;
-- A reply names the comment that starts its thread, never another reply. edited_at is NULL while the text is the original.
ALTER TABLE comments ADD COLUMN IF NOT EXISTS parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE;
ALTER TABLE comments ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS comments_parent_idx ON comments(parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    ts TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_type TEXT NOT NULL,
    actor_id TEXT,
    token_id TEXT,
    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    detail JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_ts_idx ON audit_log(ts DESC);

-- Attachments. The bytes are on disk under their SHA-256 (files.ts); a backup needs the database and that folder.
-- Access is decided by the page; a soft-deleted row is kept for audit only.
CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    data BYTEA NOT NULL,
    uploaded_by_type TEXT NOT NULL,
    uploaded_by_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS attachment_blobs (
    sha256 TEXT PRIMARY KEY,
    data BYTEA,
    size_bytes INTEGER,
    CHECK (sha256=encode(sha256(data),'hex'))
);
-- Earlier versions kept the bytes in "data". moveFilesToDisk (storage.ts) empties it and fills size_bytes: an UPDATE of the
-- whole table here would read and hash every file at the start.
ALTER TABLE attachment_blobs ALTER COLUMN data DROP NOT NULL;
ALTER TABLE attachment_blobs ADD COLUMN IF NOT EXISTS size_bytes INTEGER;
CREATE INDEX IF NOT EXISTS attachments_digest_idx ON attachments(sha256);
CREATE INDEX IF NOT EXISTS attachments_page_idx ON attachments(page_id);

-- Studio diagrams (Студія схем): every studio project belongs to one wiki space; access follows the space.
CREATE TABLE IF NOT EXISTS studio_projects (
    project_id TEXT PRIMARY KEY,
    space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS studio_projects_space_idx ON studio_projects(space_id);

-- Outgoing webhooks (admin-managed). Events are read from audit_log by server/src/webhooks.ts.
-- Нові ключі підпису шифруються ключем налаштувань.
CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    events JSONB NOT NULL DEFAULT '[]',
    space_ids JSONB,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_status INTEGER,
    last_error TEXT,
    last_at TIMESTAMPTZ
);

-- Small key/value store for server state: webhook dispatch cursor, digest schedule marker.
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional outbox for outgoing webhooks, keyed by audit_log id. The trigger below writes one row in the same
-- transaction as each audit insert, so an event exists exactly when its audit row committed. The dispatcher (webhooks.ts)
-- polls undelivered rows by id, so commit order does not matter. pending_hooks is NULL until the event is fanned out.
CREATE TABLE IF NOT EXISTS webhook_outbox (
    id BIGINT PRIMARY KEY,
    event JSONB NOT NULL,
    delivered BOOLEAN NOT NULL DEFAULT FALSE,
    pending_hooks JSONB,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_outbox_pending_idx ON webhook_outbox(id) WHERE delivered = FALSE;

-- The function is kept on one line on purpose: the migration splits this file at each semicolon that ends a line.
CREATE OR REPLACE FUNCTION webhook_outbox_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO webhook_outbox (id, event) VALUES (NEW.id, jsonb_build_object('id', NEW.id, 'ts', NEW.ts, 'actor_type', NEW.actor_type, 'actor_id', NEW.actor_id, 'action', NEW.action, 'resource_type', NEW.resource_type, 'resource_id', NEW.resource_id, 'detail', NEW.detail)) ON CONFLICT (id) DO NOTHING; RETURN NEW; END; $$;
DROP TRIGGER IF EXISTS audit_log_webhook_outbox ON audit_log;
CREATE TRIGGER audit_log_webhook_outbox AFTER INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION webhook_outbox_enqueue();

-- One-time backfill for databases that ran the old cursor dispatcher: audit rows after its cursor were not delivered yet.
-- Runs only while the old cursor exists and the flag is unset, so later restarts add nothing.
INSERT INTO webhook_outbox (id, event)
SELECT a.id, jsonb_build_object('id', a.id, 'ts', a.ts, 'actor_type', a.actor_type, 'actor_id', a.actor_id, 'action', a.action, 'resource_type', a.resource_type, 'resource_id', a.resource_id, 'detail', a.detail)
FROM audit_log a
WHERE a.id > (SELECT (s.value #>> '{}')::bigint FROM settings s WHERE s.key = 'webhooks.cursor')
  AND NOT EXISTS (SELECT 1 FROM settings f WHERE f.key = 'webhook_outbox.backfilled')
ON CONFLICT (id) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('webhook_outbox.backfilled', 'true'::jsonb) ON CONFLICT (key) DO NOTHING;

-- Case-insensitive uniqueness for space keys, group names and agent names. An index is created only while no two rows
-- collide (the check runs in SQL, so it uses the same lower() as the application's duplicate check).
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM spaces GROUP BY lower(key) HAVING COUNT(*) > 1) THEN CREATE UNIQUE INDEX IF NOT EXISTS spaces_key_lower_idx ON spaces (lower(key)); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM groups GROUP BY lower(name) HAVING COUNT(*) > 1) THEN CREATE UNIQUE INDEX IF NOT EXISTS groups_name_lower_idx ON groups (lower(name)); END IF; END $$;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM agents GROUP BY lower(name) HAVING COUNT(*) > 1) THEN CREATE UNIQUE INDEX IF NOT EXISTS agents_name_lower_idx ON agents (lower(name)); END IF; END $$;

-- One-time backfill for proposals written before title_explicit existed: an edit whose title differs from the title of its
-- base revision was a rename, so it is explicit. Runs once (flag in settings); later proposals set the flag themselves.
UPDATE proposals pr SET title_explicit = TRUE FROM revisions r
WHERE r.page_id = pr.page_id AND r.version = pr.base_version AND pr.kind = 'edit' AND pr.title <> r.title
  AND NOT EXISTS (SELECT 1 FROM settings f WHERE f.key = 'proposals.title_explicit.backfilled');
INSERT INTO settings (key, value) VALUES ('proposals.title_explicit.backfilled', 'true'::jsonb) ON CONFLICT (key) DO NOTHING;

-- Workspace settings (docs/settings.md) use the `settings` table above, one row per registered key. updated_by names
-- the admin who last changed the value. Secret values are stored as AES-256-GCM envelopes, never in clear text.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS updated_by TEXT;

-- Access version (permissions.ts, access cache). Every change that can alter who may read what, or which session or
-- agent token is valid, bumps `version` in the same transaction as the change. Readers compare it on every request, so a
-- cached grant, membership, session or token is never served after its revocation commits. The triggers are row-level
-- with WHEN clauses, so routine edits (page text, last_used_at of a token) do not invalidate anything.
CREATE TABLE IF NOT EXISTS acl_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version BIGINT NOT NULL DEFAULT 0
);
INSERT INTO acl_state (id, version) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
CREATE OR REPLACE FUNCTION acl_bump() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE acl_state SET version = version + 1 WHERE id = 1; RETURN NULL; END; $$;
-- Per-space access versions: a change to grants, pages or the archive flag of one space bumps only that space, so a page
-- created in space A does not flush the cached access of space B. acl_state stays the global version (group membership,
-- users, sessions, agents, tokens).
CREATE TABLE IF NOT EXISTS acl_spaces (space_id TEXT PRIMARY KEY, version BIGINT NOT NULL DEFAULT 0);
CREATE OR REPLACE FUNCTION acl_bump_space(sid TEXT) RETURNS void LANGUAGE plpgsql AS $$ BEGIN INSERT INTO acl_spaces (space_id, version) VALUES (sid, 1) ON CONFLICT (space_id) DO UPDATE SET version = acl_spaces.version + 1; END; $$;
CREATE OR REPLACE FUNCTION acl_bump_resource(rtype TEXT, rid TEXT) RETURNS void LANGUAGE plpgsql AS $$ DECLARE sid TEXT; BEGIN IF rtype = 'space' THEN PERFORM acl_bump_space(rid); ELSE SELECT p.space_id INTO sid FROM pages p WHERE p.id = rid; IF FOUND THEN PERFORM acl_bump_space(sid); END IF; END IF; END; $$;
CREATE OR REPLACE FUNCTION acl_grant_bump() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF TG_OP <> 'INSERT' THEN PERFORM acl_bump_resource(OLD.resource_type, OLD.resource_id); END IF; IF TG_OP <> 'DELETE' THEN PERFORM acl_bump_resource(NEW.resource_type, NEW.resource_id); END IF; RETURN NULL; END; $$;
CREATE OR REPLACE FUNCTION acl_pages_bump() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF TG_OP <> 'INSERT' THEN PERFORM acl_bump_space(OLD.space_id); END IF; IF TG_OP <> 'DELETE' THEN PERFORM acl_bump_space(NEW.space_id); END IF; RETURN NULL; END; $$;
CREATE OR REPLACE FUNCTION acl_space_bump() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM acl_bump_space(NEW.id); RETURN NULL; END; $$;
DROP TRIGGER IF EXISTS acl_grants_ins ON grants;
DROP TRIGGER IF EXISTS acl_grants_upd ON grants;
DROP TRIGGER IF EXISTS acl_grants_del ON grants;
CREATE TRIGGER acl_grants_ins AFTER INSERT ON grants FOR EACH ROW EXECUTE FUNCTION acl_grant_bump();
CREATE TRIGGER acl_grants_upd AFTER UPDATE ON grants FOR EACH ROW EXECUTE FUNCTION acl_grant_bump();
CREATE TRIGGER acl_grants_del AFTER DELETE ON grants FOR EACH ROW EXECUTE FUNCTION acl_grant_bump();
DROP TRIGGER IF EXISTS acl_members_any ON group_members;
CREATE TRIGGER acl_members_any AFTER INSERT OR UPDATE OR DELETE ON group_members FOR EACH ROW EXECUTE FUNCTION acl_bump();
DROP TRIGGER IF EXISTS acl_pages_ins ON pages;
DROP TRIGGER IF EXISTS acl_pages_del ON pages;
DROP TRIGGER IF EXISTS acl_pages_upd ON pages;
CREATE TRIGGER acl_pages_ins AFTER INSERT ON pages FOR EACH ROW EXECUTE FUNCTION acl_pages_bump();
CREATE TRIGGER acl_pages_del AFTER DELETE ON pages FOR EACH ROW EXECUTE FUNCTION acl_pages_bump();
CREATE TRIGGER acl_pages_upd AFTER UPDATE ON pages FOR EACH ROW WHEN (OLD.parent_id IS DISTINCT FROM NEW.parent_id OR OLD.space_id IS DISTINCT FROM NEW.space_id OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.owner_id IS DISTINCT FROM NEW.owner_id OR OLD.created_by_type IS DISTINCT FROM NEW.created_by_type OR OLD.created_by_id IS DISTINCT FROM NEW.created_by_id) EXECUTE FUNCTION acl_pages_bump();
DROP TRIGGER IF EXISTS acl_spaces_upd ON spaces;
DROP TRIGGER IF EXISTS acl_spaces_del ON spaces;
CREATE TRIGGER acl_spaces_upd AFTER UPDATE ON spaces FOR EACH ROW WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at) EXECUTE FUNCTION acl_space_bump();
CREATE TRIGGER acl_spaces_del AFTER DELETE ON spaces FOR EACH ROW EXECUTE FUNCTION acl_bump();
DROP TRIGGER IF EXISTS acl_users_upd ON users;
DROP TRIGGER IF EXISTS acl_users_del ON users;
CREATE TRIGGER acl_users_upd AFTER UPDATE ON users FOR EACH ROW WHEN (OLD.disabled IS DISTINCT FROM NEW.disabled OR OLD.is_admin IS DISTINCT FROM NEW.is_admin) EXECUTE FUNCTION acl_bump();
CREATE TRIGGER acl_users_del AFTER DELETE ON users FOR EACH ROW EXECUTE FUNCTION acl_bump();
DROP TRIGGER IF EXISTS acl_sessions_del ON sessions;
CREATE TRIGGER acl_sessions_del AFTER DELETE ON sessions FOR EACH ROW EXECUTE FUNCTION acl_bump();
DROP TRIGGER IF EXISTS acl_sessions_upd ON sessions;
CREATE TRIGGER acl_sessions_upd AFTER UPDATE OF expires_at ON sessions FOR EACH ROW EXECUTE FUNCTION acl_bump();
DROP TRIGGER IF EXISTS acl_agents_upd ON agents;
DROP TRIGGER IF EXISTS acl_agents_del ON agents;
CREATE TRIGGER acl_agents_upd AFTER UPDATE OF disabled ON agents FOR EACH ROW WHEN (OLD.disabled IS DISTINCT FROM NEW.disabled) EXECUTE FUNCTION acl_bump();
CREATE TRIGGER acl_agents_del AFTER DELETE ON agents FOR EACH ROW EXECUTE FUNCTION acl_bump();
DROP TRIGGER IF EXISTS acl_tokens_ins ON agent_tokens;
DROP TRIGGER IF EXISTS acl_tokens_upd ON agent_tokens;
DROP TRIGGER IF EXISTS acl_tokens_del ON agent_tokens;
CREATE TRIGGER acl_tokens_ins AFTER INSERT ON agent_tokens FOR EACH ROW EXECUTE FUNCTION acl_bump();
CREATE TRIGGER acl_tokens_upd AFTER UPDATE OF revoked_at, expires_at, agent_id, space_ids, page_ids, max_level, tools ON agent_tokens FOR EACH ROW EXECUTE FUNCTION acl_bump();
CREATE TRIGGER acl_tokens_del AFTER DELETE ON agent_tokens FOR EACH ROW EXECUTE FUNCTION acl_bump();

-- Hot-path indexes (EXPLAIN checked in server/test/dbperf-*.test.ts): tree children, comment and proposal listings,
-- membership lookups by principal, and the live-page partial index behind the tree.
CREATE INDEX IF NOT EXISTS pages_tree_live_idx ON pages(space_id, parent_id, position) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS comments_page_created_idx ON comments(page_id, created_at, id);
CREATE INDEX IF NOT EXISTS proposals_status_created_idx ON proposals(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS proposals_page_status_idx ON proposals(page_id, status);
CREATE INDEX IF NOT EXISTS group_members_member_idx ON group_members(member_type, member_id);
CREATE INDEX IF NOT EXISTS attachments_page_live_idx ON attachments(page_id, created_at, id) WHERE deleted_at IS NULL;

-- Discovery (server/src/discovery.ts): favourites and recently viewed pages, one row per user and page. Readability is
-- checked when a list is read, so a page that becomes hidden or deleted leaves the lists without any write here.
CREATE TABLE IF NOT EXISTS favorites (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, page_id)
);
CREATE INDEX IF NOT EXISTS favorites_user_created_idx ON favorites(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS page_views (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, page_id)
);
CREATE INDEX IF NOT EXISTS page_views_user_viewed_idx ON page_views(user_id, viewed_at DESC);
-- Recent changes read the newest live pages first (deleted pages are never listed, so the index leaves them out).
CREATE INDEX IF NOT EXISTS pages_updated_live_idx ON pages(updated_at DESC) WHERE deleted_at IS NULL;
-- "My drafts" and "my pages to review" read one author's live pages by status, newest first.
CREATE INDEX IF NOT EXISTS pages_owner_live_idx ON pages(owner_id, status, updated_at DESC) WHERE deleted_at IS NULL;

-- Reader feedback ("Чи була сторінка корисною?", server/src/page-feedback.ts): one answer per person and page. The
-- comment is shown to the author only; editors see the counts. page_version is the version the answer was given on.
CREATE TABLE IF NOT EXISTS page_feedback (
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    helpful BOOLEAN NOT NULL,
    comment TEXT NOT NULL DEFAULT '',
    page_version INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (page_id, user_id)
);

-- Acknowledgement of a page (server/src/page-acknowledgements.ts): the request with the text shown, whom it asks (people
-- and groups), and the marks. A person acknowledges once (the unique index); marks carried over from another wiki keep
-- the text they were given under and may be several per person. Turning the request off keeps the marks.
-- Local opt-outs must outlive audit retention.
CREATE TABLE IF NOT EXISTS acknowledgement_opt_outs (
    page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS acknowledgement_requests (
    page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
    statement TEXT NOT NULL DEFAULT '',
    enabled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    enabled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS acknowledgement_audience (
    page_id TEXT NOT NULL REFERENCES acknowledgement_requests(page_id) ON DELETE CASCADE,
    principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'group')),
    principal_id TEXT NOT NULL,
    PRIMARY KEY (page_id, principal_type, principal_id)
);
CREATE TABLE IF NOT EXISTS page_acknowledgements (
    id TEXT PRIMARY KEY,
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_version INTEGER,
    acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    imported BOOLEAN NOT NULL DEFAULT FALSE,
    statement TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS page_acknowledgements_once_idx ON page_acknowledgements(page_id, user_id) WHERE NOT imported;
CREATE INDEX IF NOT EXISTS page_acknowledgements_page_user_idx ON page_acknowledgements(page_id, user_id, acknowledged_at DESC);

-- Зв’язки зберігаються окремо від рекомендацій за подібністю тексту.
CREATE TABLE IF NOT EXISTS page_links (
    source_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL,
    PRIMARY KEY (source_id, target_id)
);
CREATE INDEX IF NOT EXISTS page_links_target ON page_links(target_id,source_id);
CREATE TABLE IF NOT EXISTS wiki_backfills (name TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS agent_requests (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    space_key TEXT NOT NULL,
    requested TEXT NOT NULL CHECK (requested IN ('read','comment','propose','edit')),
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at TIMESTAMPTZ,
    decided_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_pending_space ON agent_requests(agent_id,lower(space_key)) WHERE status='pending';

-- Imported objects and where they came from (server/src/import/sources.ts): a repeat import updates what changed at the
-- source and never creates duplicates. source = importer + normalised base URL, e.g. 'confluence:https://wiki.example.com'.
CREATE TABLE IF NOT EXISTS import_sources (
    source TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('space', 'page', 'attachment', 'comment')),
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    source_version INTEGER,
    target_version INTEGER,
    source_url TEXT NOT NULL DEFAULT '',
    source_author TEXT NOT NULL DEFAULT '',
    source_created_at TIMESTAMPTZ,
    source_updated_at TIMESTAMPTZ,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (source, kind, source_id)
);
CREATE INDEX IF NOT EXISTS import_sources_target_idx ON import_sources(target_id);
-- Comments joined the kinds after the table was first made: an older check is replaced, once.
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_sources_kind_check' AND pg_get_constraintdef(oid) LIKE '%comment%') THEN ALTER TABLE import_sources DROP CONSTRAINT IF EXISTS import_sources_kind_check; ALTER TABLE import_sources ADD CONSTRAINT import_sources_kind_check CHECK (kind IN ('space', 'page', 'attachment', 'comment')); END IF; END $$;

-- Page templates: of one space, or of the whole wiki when space_id is NULL. files lists the files of the text (id in the
-- text, name, type, size, sha256): a template keeps their bytes in attachment_blobs itself, so it outlives the page it was
-- made from.
CREATE TABLE IF NOT EXISTS page_templates (
    id TEXT PRIMARY KEY,
    space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    content_md TEXT NOT NULL,
    files JSONB NOT NULL DEFAULT '[]',
    created_by_type TEXT NOT NULL,
    created_by_id TEXT,
    updated_by_type TEXT NOT NULL,
    updated_by_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS page_templates_space_idx ON page_templates(space_id);

-- Notifications (server/src/notifications.ts). Who follows a page or a space. A person who stopped keeps a row with
-- active = FALSE, so that taking part in the page again does not make them follow it again.
CREATE TABLE IF NOT EXISTS watches (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
    space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(page_id, space_id) = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS watches_page_idx ON watches(page_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS watches_space_idx ON watches(space_id, user_id);
-- One row per person and event. mail_at is when its mail is due; NULL when there is none to send. changes counts the
-- events gathered in the row while it was unread.
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('mention', 'reply', 'comment', 'update', 'new_page', 'acknowledgement', 'proposal_accepted', 'proposal_rejected')),
    page_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
    comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
    proposal_id TEXT REFERENCES proposals(id) ON DELETE CASCADE,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    changes INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    read_at TIMESTAMPTZ,
    mail_at TIMESTAMPTZ,
    mail_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, updated_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS notifications_gathered_idx ON notifications(user_id, page_id, kind) WHERE read_at IS NULL AND kind IN ('update', 'acknowledgement');
CREATE INDEX IF NOT EXISTS notifications_page_idx ON notifications(page_id, kind);
CREATE INDEX IF NOT EXISTS notifications_comment_idx ON notifications(comment_id) WHERE comment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_proposal_idx ON notifications(proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_mail_idx ON notifications(mail_at) WHERE mail_at IS NOT NULL;
