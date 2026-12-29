# Workspace settings: contract

One registry on the server describes every setting (key, section, type, label, help, default, limits, options, secret flag, scope). The admin UI is generated from it, so every option gets the same validated, consistent control.

## Precedence and storage

`value = database ?? environment ?? default`. Table `settings(key text primary key, value jsonb not null, updated_at timestamptz, updated_by text)`. The env mapping is per field (`env: "MAX_UPLOAD_MB"` etc.) so existing deployments keep working; the UI shows the source of each value (`db` / `env` / `default`) and lets the admin reset a field to its env/default.

Secrets (`secret: true`) are encrypted at rest with AES-256-GCM. Key: `SETTINGS_ENCRYPTION_KEY` (base64, 32 bytes) or, if absent, a random key generated once into `<data dir>/settings.key` (mode 0600, included in backups next to the database? NO: excluded; document that restoring onto a new host needs the key or secrets must be re-entered). Secrets are never returned: the API returns `{ set: boolean, hint: "…1A2B" | null, source }`. Setting a secret: send the new string; clearing: send `null`; omitting keeps it.

Key rules: a key is never created next to stored secrets. With secrets stored and no key on the instance, saving a secret answers 409 and nothing is written; the key file must be restored first. A key that does not decrypt the stored secrets also refuses a secret save (409), so two instances with different keys cannot fork the secrets. Several instances sharing one database therefore set the same `SETTINGS_ENCRYPTION_KEY`. A stored secret this instance cannot read shows `unreadable: true` in the admin view (not "not set"); clearing it with `null` still works. A damaged `settings.key` does not stop the start: its secrets are unreadable, the other settings load, and saving a secret answers 409 without touching the file.

Every change writes one audit row `settings.update` with `{ changed: [keys], from/to for non-secret values }` (secret values never logged). `digest.webhookUrl` keeps only its host in from/to, because its path or query may carry a token. Changes apply live (in-memory cache invalidated on write; multi-instance: re-read every 30 s).

Validation: zod schema generated from the registry; unknown keys refused (400); per-field limits enforced server-side.

## API

- `GET /api/settings/public` (no auth): only fields with `scope: "public"` (login screen and branding).
- `GET /api/settings/client` (any signed-in user): fields with scope `public` or `client` (appearance, feature flags the UI needs).
  - The web client falls back to the public subset only on 401 or 403 (signed out or refused). Any other failure keeps the snapshot already loaded. Until a signed-in snapshot is loaded, the `ai.*` and `voice.enabled` switches are off in the browser; the server enforces them on every request.
  - A refusal for a feature or configuration reason (AI 403 or 503; dictation 400, 403 or 503) reloads the snapshot and asks the AI and dictation status again, so open tabs follow admin changes without a reload.
- `GET /api/admin/settings` (workspace admin): `{ sections: [...registry with values, sources, secret hints] }`.
- `PATCH /api/admin/settings` (admin): `{ values: { key: value | null } }` -> same shape as GET. `null` = reset to env/default (for secrets: clear).
- `POST /api/admin/settings/test/:kind` (admin): live checks: `ai` (tiny request with the configured key and model), `smtp`, `telegram`, `webhook`, `voice` (one second of silence sent to the configured speech service). `smtp` sends a test letter to the administrator who asks. Returns `{ ok, message }`; never echoes secrets.

## Field types

`boolean`, `integer` (min, max, step, unit), `number` (min, max, step), `string` (maxLength, placeholder, pattern), `text` (multiline, maxLength), `select` (options [{value,label,description?}]), `multiselect`, `list` (string list, item pattern, max items), `secret`, `color` (one of the theme palette names), `timezone`, `time` (HH:MM).

## Sections and fields (key: type = default; notes)

### general — Загальні
- `general.workspaceName`: string = "WikiRazom" (public)
- `general.tagline`: string = "База знань команди" (public)
- `general.publicUrl`: string = env PUBLIC_URL or "" (public address for links in notification mail and for the studio's links: project URLs, studio webhooks, agent docs; the studio reads it at start-up, so there a change applies after a restart; empty means localhost)
- `seo.linkPreviewTitles`: boolean = false (admin form only: bots that fetch a link get the page and space names in the card, only for what every employee can read without a grant of their own; never the content, authors or tags; drafts, trashed pages, archived spaces and restricted pages or spaces show the brand; see link-preview.ts)
- `general.language`: select uk|en = uk (client)
- `general.timezone`: timezone = "Europe/Kyiv" (admin form only: no code applies it yet; the digest schedule runs on the server's own timezone, set by APP_TZ in Docker, see README)
- `general.dateFormat`: select long|short|iso = long (client)
- `general.weekStart`: select monday|sunday = monday (client)
- `general.supportContact`: string = "" (client; shown in help/empty states)

### appearance — Вигляд
- `appearance.accent`: color = brand (client) — brand, blue, indigo, violet, grape, pink, red, orange, yellow, green, teal, cyan
- `appearance.colorScheme`: select auto|light|dark = auto (client; default for users who did not choose)
- `appearance.density`: select comfortable|compact = comfortable (client)
- `appearance.radius`: select sm|md|lg = md (client)
- `appearance.fontScale`: integer 90..120 step 5 % = 100 (client)
- `appearance.readingWidth`: integer 640..1000 step 20 px = 760 (client)
- `appearance.sidebarWidth`: integer 232..360 step 8 px = 272 (client)
- `appearance.showSpaceIcons`: boolean = true (client)
- `appearance.showSidebarCounts`: boolean = true (client)
- `appearance.showToc`: boolean = true (client)
- `appearance.showChildPages`: boolean = true (client)
- `appearance.showBreadcrumbs`: boolean = true (client)
- `appearance.loginHeadline`: string = "Одна вікі для всієї команди" (public)
- `appearance.loginLead`: text = current lead (public)
- `appearance.loginShowFeatures`: boolean = true (public)

### security — Безпека і доступ
- `security.sessionDays`: integer 1..365 = 30
- `security.sessionIdleHours`: integer 0..720 = 0 (0 = off)
- `security.loginMaxFailures`: integer 3..50 = 10
- `security.loginLockMinutes`: integer 1..1440 = 15
- `security.passwordMinLength`: integer 8..128 = 10
- `security.passwordRequireMixed`: boolean = false (letters and digits)
- `security.allowedEmailDomains`: list = [] (empty = any; applies to new users)
- `security.cookieSecure`: select auto|always|never = env COOKIE_SECURE ("1" -> always) else auto (auto = Secure when the request is HTTPS)
- `security.agentsEnabled`: boolean = true (false: all agent tokens refused)
- `security.mcpEnabled`: boolean = true
- `security.agentTokenMaxDays`: integer 1..3650 = 365
- `security.agentDefaultMaxLevel`: select read|comment|propose|edit = propose

### content — Контент
- `content.defaultReviewDays`: integer 0..3650 = 0 (0 = no review cycle for new pages)
- `content.maxPageKb`: integer 64..4096 = 1024
- `content.maxTagsPerPage`: integer 1..100 = 20
- `content.commentsEnabled`: boolean = true
- `content.acknowledgementsEnabled`: boolean = true (false: the acknowledgement button is hidden, marks given stay)
- `content.attachmentsEnabled`: boolean = true
- `content.maxUploadMb`: integer 1..200 = env MAX_UPLOAD_MB or 20
- `content.allowedUploadTypes`: multiselect of the attachment allowlist = all
- `content.proposalsEnabled`: boolean = true
- `content.agentsMustPropose`: boolean = true (agent edits always become proposals)
- `content.exportEnabled`: boolean = true
- `content.historyLimit`: integer 0..10000 = 0 (0 = keep every version)

### search — Пошук
- `search.stemming`: boolean = true
- `search.typoTolerance`: select off|1|2 = 1 (max edit distance)
- `search.layoutFix`: boolean = true
- `search.translit`: boolean = true
- `search.resultsLimit`: integer 5..50 = 20
- `search.snippetLength`: integer 120..400 = 240
- `search.titleBoost`: integer 1..10 = 4
- `search.recencyBoost`: integer 0..5 = 1
- `search.includeComments`: boolean = false
- `search.includeAttachmentNames`: boolean = true
- `search.minQueryLength`: integer 1..3 = 1

### ai — AI
- `ai.enabled`: boolean = true (client: feature flag)
- `ai.apiKey`: secret, env ANTHROPIC_API_KEY
- `ai.answerModel`: select = claude-sonnet-5-5 — options: claude-haiku-5-5 ("Haiku 5.5 — найшвидша й найдешевша"), claude-sonnet-5-5 ("Sonnet 5.5 — найкраща якість відповідей")
- `ai.pageModel`: select = claude-sonnet-5-5 (same options)
- `ai.writeModel`: select = claude-haiku-5-5 (same options)
- `ai.proposalModel`: select = claude-sonnet-5-5 (same options)
- `ai.maxOutputTokens`: integer 256..8192 step 256 = 2048
- `ai.requestsPerHour`: integer 1..2000 = env AI_MAX_REQUESTS_PER_HOUR or 120 (per user)
- `ai.maxContextPages`: integer 1..20 = 8
- `ai.answerLanguage`: select auto|uk|en = auto
- `ai.customInstructions`: text maxLength 4000 = "" (appended to every system prompt, e.g. company tone)
- `ai.featurePalette`, `ai.featurePanel`, `ai.featurePage`, `ai.featureEditor`, `ai.featureProposals`: boolean = true (client)
- `ai.showModelName`: boolean = true (client)

### voice — Голос і диктування

The page records from the microphone; the server turns the audio into text with an OpenAI-compatible speech service (`provider` `openai` or `local`), or the page does it itself with the Web Speech API (`browser`, no audio reaches the server). Endpoints:

- `POST /api/voice/transcribe` (signed-in people only; agents get 403): multipart with the file in field `audio`, and optional fields `language` (auto|uk|en|pl|de; overrides the setting), `context` (page title, up to 300 characters) and `polish` ("1" or "0"; without it `voice.aiPolish` applies). Answers `{ text, provider, model, durationMs, polished }`.
- `GET /api/voice/status` (signed-in people only): `{ enabled, provider, maxSeconds, language, configured }`, no secrets. `configured` is false while the server provider has no key, address or model (the browser provider is always configured); the page then hides the microphone, because a recording could not be sent.

Settings:
- `voice.enabled`: boolean = true (client)
- `voice.provider`: select openai|local|browser = openai (client)
- `voice.openaiApiKey`: secret, env `OPENAI_API_KEY`
- `voice.openaiBaseUrl`: string = "https://api.openai.com/v1" (http(s), no user name or password in the address)
- `voice.openaiModel`: select gpt-4o-mini-transcribe (default), gpt-4o-transcribe, gpt-transcribe, whisper-1
- `voice.localUrl`: string = "" (http(s), no credentials; a private address is allowed, for example `http://localhost:8000/v1` for faster-whisper-server, Speaches or whisper.cpp with an OpenAI-compatible `/audio/transcriptions`)
- `voice.localApiKey`: secret, optional (the local service often needs none)
- `voice.localModel`: string = "whisper-1"
- `voice.language`: select auto|uk|en|pl|de = uk (client); auto leaves the language out of the request
- `voice.maxSeconds`: integer 10..900 = 300 (client): the page stops recording after this time
- `voice.aiPolish`: boolean = false (client): the transcript goes through the fast AI model (`ai.writeModel`) for punctuation, removal of filler words and Markdown lists; the meaning stays. Needs AI enabled and a key; if the call fails the raw transcript is returned with `polished: false`
- `voice.requestsPerHour`: integer 1..2000 = 120 (per user)
- `voice.vocabulary`: text, up to 2000 characters = "" (comma-separated product, person and project names; sent as the recognition hint together with the page title, cut to 800 characters)

Rules:
- Accepted types: audio/webm, audio/ogg, audio/mp4, audio/mpeg, audio/wav, audio/x-wav. The declared type must match the file's own bytes (400 otherwise); codec parameters are ignored. Larger than 25 MB: 413.
- `voice.enabled` off: 403 "Диктування вимкнено". `browser` provider on the server: 400. Over the hourly limit: 429.
- Upstream: 401 and 403 become 502 "Сервіс розпізнавання відхилив ключ"; 413 and 429 keep their meaning; other failures are 502; no answer within 120 s is 504. The log line holds the HTTP status and the error type, never the key, the audio or the text.
- Audit: one row `voice.transcribe` per delivered transcript with `{ provider, model, bytes, durationMs, polished }`. No audio, text or key is recorded.
- Admin test (`voice`): one second of generated silence is sent to the configured provider; the answer names the model.
- Security headers of the SPA shell: `Permissions-Policy: microphone=(self), camera=(), geolocation=(), payment=()`; the CSP allows `media-src 'self' blob:` for recorded playback.

### mail — Пошта (необов'язково)
- `digest.smtpHost`, `digest.smtpPort`, `digest.smtpTls` select starttls|tls|none, `digest.smtpUser`, `digest.smtpPassword` secret, `digest.smtpFrom`: the wiki's mail server and sender. The keys keep their older prefix.
- `notifications.mailEnabled`: boolean = false (also mails people their notifications, see [notifications.md](notifications.md))
- `GET /api/admin/settings/mail` (admin): `{ missing, failure }`: the keys still to be filled in before people can be mailed, and why the last letter failed (`{ at, reason, code }`, or null after one has gone out).

### notifications — Сповіщення і дайджест
- `digest.enabled`: boolean, `digest.weekday`: select monday..sunday, `digest.time`: time "09:00", and the channels, which apply at once (server/src/digest.ts `digestConfig`): Telegram (`digest.telegramBotToken` secret, `digest.telegramChatId`), `digest.smtpTo` list (through the server of the mail section), webhook (`digest.webhookUrl`). A channel that is only half filled in is left out.

### integrations — Інтеграції
- `webhooks.enabled`: boolean = true
- `webhooks.timeoutSeconds`: integer 1..60 = 10
- `webhooks.maxAttempts`: integer 1..20 = 4; змінної середовища немає
- `studio.enabled`: boolean = true (client; hides diagrams UI; the server mount stays as configured at start)

### google — Google Drive

Contract and browser flow: `docs/google.md`. Client-scoped fields are sent to signed-in people, because the browser runs the Google sign-in and the file picker. No Google token ever reaches the server.

- `google.enabled`: boolean = false (client): turns the Drive import and the Google embeds on. Off: the import buttons are hidden and the SPA CSP stays at its base.
- `google.clientId`: string = "" (client): OAuth 2.0 Web client ID, `^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$` (empty = sign-in off).
- `google.apiKey`: string = "" (client): browser API key, restricted by HTTP referrer to this site and to the Picker, Drive and Sheets APIs. Not a secret by design; only admins can change it.
- `google.appId`: string = "" (client): Cloud project number (digits), passed to Picker `setAppId`.
- `google.hostedDomain`: string = "" (client): optional Workspace domain hint (`hd`). A hint only; the wiki does not check it.
- `google.allowFolderImport`: boolean = true (client): folders may be imported as page trees.
- `google.maxFilesPerImport`: integer 1..500 = 100 (client): files per folder import.

Check `google` (`POST /api/admin/settings/test/google`): the client ID has the expected shape and the API key is set. No network call.

CSP when `google.enabled` is on (added to the SPA shell only, nothing else):
- `script-src` + `https://apis.google.com https://accounts.google.com`
- `frame-src` + `https://docs.google.com https://drive.google.com https://accounts.google.com https://content.googleapis.com`
- `connect-src` + `https://www.googleapis.com https://content.googleapis.com https://sheets.googleapis.com`
- `img-src` + `https://*.googleusercontent.com https://drive-thirdparty.googleusercontent.com`

The policy is built per process and rebuilt after any settings change.

`POST /api/pages/:id/attachments/from-url` with `{ url }` re-hosts a file from Google (pasted images, Drive files). Edit access to the page is required (agents need the same token rights as for uploads); `content.attachmentsEnabled` applies.
- https only; the host must be `docs.google.com`, `drive.google.com` or a subdomain of `googleusercontent.com`, matched on the parsed URL. No user name or password, no port, no IP literal.
- Every address the host resolves to must be public. Redirects: at most 3, each one checked the same way. The socket connects only to checked addresses.
- 10 s for the whole operation; the body is capped at `content.maxUploadMb` while it streams.
- The type is decided by the upload rules (magic bytes, allowlist). A web page (`text/html`) is refused: a sign-in page is not a file.
- Errors: 400 bad URL or host, 403 no access, 413 too large, 415 type not allowed, 502 upstream failure (including redirects to a refused address and timeouts). Success answers 201 with the attachment, like an upload.

### data — Дані та аудит
- `audit.retentionDays`: integer 0..3650 = 0 (0 = keep forever; a daily job prunes older rows)
- `data.trashRetentionDays`: integer 0..3650 = 30 (soft-deleted pages purged after N days; 0 = never)

## UI

Admin -> "Налаштування" tab: left section list with icons and search across all settings (label + help + key), right form for the section; each field shows label, help, control, source badge (БД / env / типово), "Скинути" for overridden values; sticky save bar when dirty ("Незбережені зміни: N", Скасувати / Зберегти); test buttons for AI/SMTP/Telegram/webhook; secrets as masked input with "Змінити" / "Очистити". Client settings apply live after save (theme accent, density, widths, feature flags) via a `useSettings()` context loaded from `/api/settings/client`.
