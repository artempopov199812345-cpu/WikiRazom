# WikiRazom

A self-hosted wiki for teams and AI agents. Keep articles, diagrams and files in one workspace. People can edit in the browser, while agents use MCP to search, propose changes and link related pages. Permissions and revision history let teams review and recover changes.

[Українська документація](README.uk.md) · [MCP guide](docs/agents.md) · [CI runs](https://github.com/artempopov199812345-cpu/WikiRazom/actions)

## Try it locally

Install Node.js 26 with npm 11. In a fresh checkout, run

```sh
git clone https://github.com/artempopov199812345-cpu/WikiRazom.git
cd WikiRazom
npm run quickstart
```

Open [localhost on port 3426](http://127.0.0.1:3426) and create the first administrator. The interface defaults to Ukrainian. Choose English in the appearance menu. Local mode uses embedded PGlite and keeps data under `server/data`. No external AI account is required.

Use `npm run local` for subsequent starts and `npm run stop` from another terminal to shut down safely. After updating dependencies or the web client, stop the app and rerun quickstart.

## Run with PostgreSQL

With Docker Compose and Bash, run `bash scripts/deploy.sh` from the repository root. Set `POSTGRES_PASSWORD` and `PUBLIC_URL` in your environment or a private, untracked `.env` first. Use a long random alphanumeric database password and the exact external origin without a trailing slash. The script prompts for the initial administrator and starts two containers: `web` (the site, which also passes the API through) on 127.0.0.1:3000 and `server` (API and MCP, for other services and agents) on 127.0.0.1:3001; set `SERVER_PORT` to change the latter. Run the same script to update: once the wiki is set up it asks for nothing, rebuilds and restarts the two containers. For other starts use `docker compose up -d --wait`. An administrator who cannot sign in gets a new password from the server's console: `docker compose run --rm --no-deps -T server node --import tsx server/scripts/reset-password.ts --email <email>` prints a random one (with `--password-from-env` it sets `WIKIRAZOM_ADMIN_PASSWORD` instead) and ends the account's sessions.

Compose uses PostgreSQL 17 for both the wiki and Studio. Pages and accounts are in the volume `pgdata`, attached files in `files` ([how they are stored](docs/file-storage.md)), Studio data in `appdata`; Docker creates all three at the first start. Back them up together, the database before the files. Back up the settings encryption key separately. Restoring the database without it prevents signing deliveries for newly created or rotated webhooks. Existing plaintext webhook secrets remain readable until rotation. For network access, configure HTTPS and forward the original Host header. To let the wiki see each person's address behind the proxy (failed logins are counted per email and address), set `TRUST_PROXY` in `.env` to the proxy's addresses or subnets as the site container sees them, `172.16.0.0/12` for a proxy on the same server. Review the [deployment and recovery guide](README.uk.md) and [release checklist](docs/release-check.md) before opening access.

## Optional file scanning and sign-in

For ClamAV on Linux, set `WIKI_SCAN=clamav` in the private `.env`. Set `COMPOSE_FILE=docker-compose.yml:compose.clamav.yaml` there too (on Windows use a semicolon between the filenames). Compose starts the scanner on a separate network without publishing its port. The first start downloads the scanner image and initializes signatures. Scanning is **off by default**. When enabled, uploads to the wiki and integrated Studio fail if the scanner cannot confirm a clean result.

Set `WIKI_STORAGE_BYTES` and `WIKI_SPACE_BYTES` to cap wiki attachment storage. Uploads also stop while less than 1 GiB of the disk is free (`WIKI_STORAGE_RESERVE_BYTES`). For Keycloak, configure `WIKI_OIDC_ISSUER` and `WIKI_OIDC_CLIENT` with HTTPS, link and test the administrator first, then enable `WIKI_REQUIRE_MFA=1`. Read the [recovery checklist](docs/release-check.md) before enforcing MFA.

## Development

Run `npm ci` and `npm ci --prefix studio` before the development checks.

```sh
npm run typecheck
npm run build
npm test
npm test --prefix studio
```

`npm run build:uncompressed -w web` builds the web app without the precompressed `.br` and `.gz` files, which takes much less time; the files are then served as they are, so use it only for local checks.

GitHub Actions runs the build, unit tests, browser checks, secret scan and Docker Compose startup on pushes and pull requests. The nightly workflow checks dependencies, backup recovery and a 100-user workload. Select 250 or 500 users manually for a heavier run. Both include 40 agents.

A version tag such as `v1.0.0` runs CI before publishing a GitHub Release. The Windows ZIP and Linux tarball contain source files and require Node.js. Load the Linux container image with `docker load -i WikiRazom-Docker.tar.gz`. The release workflow's manual run checks the packages without publishing them.

The [load test guide](server/scripts/loadtest/README.md) explains how to measure performance on disposable data. The 500-user target is still under evaluation.

## License

WikiRazom is licensed under [GNU AGPL version 3 only](LICENSE). Third-party software and fonts retain their own licenses. If you deploy a modified version, update the source link in Help to point to the corresponding source for your deployment.
