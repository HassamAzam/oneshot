# Server setup

One script takes a fresh Ubuntu 22.04 / 24.04 or Debian 12 host to a running Oneshot:
`scripts/setup-server.sh`. It is idempotent. Every step checks first and does nothing when the
host already has what it needs, so re-running it is always safe, and re-running it is also how
you upgrade (`git pull`, then run it again). `--check` only reports what is missing.

```sh
sudo git clone <oneshot repo> /srv/oneshot
sudo /srv/oneshot/scripts/setup-server.sh                      # 1st run: writes the env template, stops
sudo $EDITOR /etc/oneshot/oneshot.env                         # fill in every REPLACE_ME
sudo /srv/oneshot/scripts/setup-server.sh --start             # installs everything, starts services
sudo /srv/oneshot/scripts/setup-server.sh --check             # any time: what is missing, exit 1 if anything
```

Options: `--env-file <path>` (default `/etc/oneshot/oneshot.env`), `--start` (otherwise the units
are only enabled), `--with-cypress` (xvfb and the Cypress system libraries, for the local
automation tests mode), `--skip-apt`, `--refresh-baseline`.

## Before you start: network

`gitlab.arbisoft.com` is network-gated. Off the office network or VPN it answers
`HTTP 403 "RBAC: access denied"` to every request, and the clone and every ticket then fail. The
script tests `https://gitlab.arbisoft.com/api/v4/version` and says so in plain words. If it is
refused, either ask DevOps to allow-list the server, or run the FortiClient tunnel with
`openfortivpn` (`sudo apt-get install -y openfortivpn`, then
`sudo openfortivpn <gateway>:<port> -u <user>`, or as a systemd service with
`/etc/openfortivpn/config`). Note that npm is blocked while some VPN profiles are up: install the
packages first, then bring the tunnel up.

## The env file

`deploy/oneshot.env.example` lists every key and marks which are required. It is copied to
`/etc/oneshot/oneshot.env` (directory 0700, file 0600, owned by `oneshot`). The same file is
read by systemd (`EnvironmentFile=`), by `npm run setup -- --from-env --env-file`, which writes
`/srv/oneshot/.env` from it, and by `scripts/provision-seed.cjs`. Use plain `KEY=value` lines
with absolute paths: systemd expands neither `~` nor `$VAR`.

Required: `GITLAB_REPO_URL`, `ONESHOT_GITLAB_TOKEN` (or `GITLAB_TOKEN`), a Claude subscription credential (either
`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or a one-time `sudo -u oneshot -H claude` then
`/login` after install; never `ANTHROPIC_API_KEY`),
`ONESHOT_TEST_LOGIN` (`email:password`), `DB_NAME`, `DB_USER`, `DB_PASSWORD`, and
`ONESHOT_DASHBOARD_TOKEN`. A fresh server also needs `ONESHOT_DB_DUMP`, a `pg_dump` of a dev or
staging database. ERP's migrations do not apply to an empty database (verified: a data migration
reads `core_historicalperson.is_hourly_deel_contractor` before the migration that adds it), so
without a dump the seed's `migrate` step fails. The script refuses to go on while any of them is unset or still says
`REPLACE_ME`, and names them all at once.

On a server every path is explicit, and nothing falls back to `~/Documents`: `WORK_REPO=/srv/erp`,
`ONESHOT_SEED_FROM=/srv/erp`, `WT_ROOT=/srv/erp-wt`, and `CONTEXT_REPO=/srv/erp`.
`ONESHOT_SKILLS_ROOT` and `ONESHOT_SESSION_PATH` are optional.

A 10-ticket server:

```
ONESHOT_CONCURRENCY=10
PORT_POOL=8100-8109
ONESHOT_APP_PORTS=8010-8012
ONESHOT_LOCAL_TESTS_PORT=8030
ONESHOT_LOCAL_TESTS_FE_PORT=9030
ONESHOT_BRINGUP_PARALLEL=2
ONESHOT_PER_RUN_DB=1
ONESHOT_DB_BASELINE=hrdb_baseline
```

Webpack takes each Django port + 1000 (9100-9109), so keep that range free too. Never put a `#`
comment on the same line as a value: systemd keeps it as part of the value.

## What the script does, in order

1. **Env file.** If it is missing, the script writes the template and stops. It also checks
   that every required key is set.
2. **Packages.** It installs `git curl build-essential lsof procps iproute2 postgresql
   postgresql-client redis-server redis-tools memcached libpq-dev unixodbc-dev tesseract-ocr`.
   `wkhtmltopdf` is installed when the release still ships it, and the script warns when it does
   not. Either `lsof` or `ss` (iproute2) is required for port and pid probing (otherwise it fails
   with `E_NO_PROBE`), and both are installed.
3. **Python 3.12.** Ubuntu 24.04 ships it. Ubuntu 22.04 gets it from the deadsnakes PPA. Debian 12
   has only 3.11, so the script builds 3.12 into `/usr/local` (`make altinstall`).
4. **Node 22** from NodeSource's apt repository (signed keyring, not a piped script), and
   **Claude Code**: `npm i -g @anthropic-ai/claude-code`.
5. **User and directories.** It creates the system user `oneshot` (home `/home/oneshot`), then
   `/srv/oneshot`, `/srv/erp`, `/srv/erp-wt`, `/srv/logs`, `/srv/erp-wt/logs` and `/etc/oneshot`
   (0700). The two `logs` directories exist because `hrdb/settings.py` logs to
   `<checkout>/../logs` and Django refuses to start without it.
6. **Postgres.** It sets `max_connections = 300`, because every run gets its own database. It
   creates (or re-syncs) the `DB_USER` role with `LOGIN CREATEDB` and the env file's password,
   creates `DB_NAME`, and restores `ONESHOT_DB_DUMP` only while that database has no tables. The
   dump may be `.sql`, `.sql.gz`, `.dump` (`pg_dump -Fc`) or `.dump.gz`; the format is detected
   from the content.
7. **`~oneshot/.pgpass`** (mode 600). Every `psql` Oneshot runs uses `-w` and never prompts, so the
   password has to come from here (peer/trust auth would also work).
8. **Redis.** It is enabled, with `databases 32`. Run databases use indexes 1 to 10, local tests
   use 15, and 0 is the seed's.
9. **GitLab reachability** (see above).
10. **Oneshot install.** It runs `npm ci` in `/srv/oneshot` as `oneshot`, but only when
    `package-lock.json` has changed (a hash stamp in `node_modules`). Playwright's system
    libraries are installed as root and chromium as `oneshot`, into `PLAYWRIGHT_BROWSERS_PATH`,
    which defaults to `~/.cache/ms-playwright`.
11. **`.env`.** `npm run setup -- --from-env --env-file /etc/oneshot/oneshot.env` writes
    `/srv/oneshot/.env` in one atomic write, at mode 600. It writes nothing when a required key
    is missing.
12. **Seed.** `node scripts/provision-seed.cjs --env-file ...` (see the next section).
13. **Per-run baseline.** `node scripts/app.cjs baseline --refresh --terminate` builds the
    template that per-run databases are copied from, and only when it does not exist yet
    (`--refresh-baseline` forces a rebuild). Per-run databases stay off until this template
    exists.
14. **Oneshot Board**, only with `ONESHOT_BOARD=1` (see *Oneshot Board* below). It clones the
    board to `/srv/oneshot-board` on `BOARD_REF` (default `main`). When an existing checkout is
    on another branch, a normal run fetches `BOARD_REF` and checks it out, and dies if local
    changes block the checkout; `--check` only reports it. A checkout already on `BOARD_REF` is
    not pulled (see *To upgrade the board*). `BOARD_REF` must be a branch name, not a tag or a
    sha: the script compares it with the checkout's branch. It creates `BOARD_MEDIA_DIR`
    (default `/srv/oneshot-board/media`), and creates `BOARD_DB_NAME` (default `oneshot_board`)
    in this Postgres, owned by `DB_USER` and empty. It warns when Postgres listens beyond loopback. It writes `/etc/oneshot/board.env`,
    runs `npm ci` + `next build` (only when the lock file or the board's commit changed), applies
    the board's `db/schema.sql` (idempotent, every pass), warns while the board has no login, and
    prints the `ufw allow` line when ufw is active and the board port is closed.
15. **systemd.** It installs `deploy/systemd/oneshot-conductor.service`, the window timer and,
    with `ONESHOT_BOARD=1`, the two board units, runs `daemon-reload`, and enables them. With
    `--start` it also (re)starts them. It disables and deletes the retired
    `oneshot-dashboard.service` (:8787) when it finds it.
16. **Verdict.** It runs `node src/lib/appenv.cjs --env-file ...`, the same checks doctor's
    *Host prerequisites* section runs. It exits 1 on any FAIL and prints the fix line.

## The seed: `scripts/provision-seed.cjs`

The seed is the installed ERP clone that every worktree borrows `venv`, `node_modules`,
`staticfiles` and its two gitignored settings files from. Each step is check, then do, then
verify, and prints one line: `ok` (nothing to do), `did`, or `FAIL` with a `fix:` line. The first
FAIL stops the run.

| Step | Check | Do |
|---|---|---|
| credentials | an https clone is needed and git has no credential for the host (after `setup-server.sh` it has: `scripts/git-credential-oneshot.cjs`, below) | `credential.<origin>.helper store` + `~/.git-credentials` (0600) from the GitLab token |
| clone | `WORK_REPO/.git` exists | `git clone GITLAB_REPO_URL` |
| venv | `venv/bin/python` is 3.12 and `requirements/base.txt` hash = `venv/.oneshot-requirements.sha256` | `python3.12 -m venv venv`, `pip install -r requirements/base.txt` |
| npm | `package-lock.json` hash = `node_modules/.oneshot-lock.sha256` | `npm ci` |
| settings | `hrdb/local_settings.py` equals the rendered template, or is hand-made (left alone) | render `config/erp/local_settings.template.py` (0600) |
| configjs | `frontend/src/constants/config.js` has every key of `config.example.js` | compose it, keeping existing values |
| logs | `<seed>/../logs` and `WT_ROOT/logs` exist (hrdb/settings.py's LOG_ROOT; Django will not start without it) | `mkdir -p` |
| database | `DB_NAME` exists | `CREATE DATABASE` |
| migrate | `migrate --check` passes | `migrate` |
| collectstatic | `staticfiles/staticfiles.json` exists | `collectstatic` |
| testuser | `ONESHOT_TEST_LOGIN` can log in (User, linked Person, active, password) | create/repair the user; a new one is a superuser with a minimal Person |

Flags are `--check` (report only), `--only a,b`, `--skip a,b` and `--env-file`. Python always
starts with `import ssl, hashlib` before Django loads. Without it, this venv writes corrupted
password hashes.

No `/etc/hrdb/settings.ini` is needed. The tracked `hrdb/settings.py` and `hrdb/config.py` never
read it; only a deployed `local_settings.py` does. The generated file carries its values as plain
literals, which is also what `src/lib/rundb.cjs` needs when it re-points each worktree's copy at
its own `oneshot_run_<iid>_<hex>` database and Redis DB. Delete the file's first line
(`# ONESHOT-GENERATED`) to make it yours, and provision-seed will leave it alone from then on.

## Run window

The conductor runs only inside `ONESHOT_WINDOW` (default `01:10-00:50`: all day except 00:50–01:10;
either end may be an hour like `1-0` or a clock time; `always` turns the window off). The server
reboots itself at 01:00 (root's crontab), so the stop at 00:50 gives a run mid-phase ten minutes to
reach a checkpoint; a phase cut by the reboot is re-attempted as an infra death when the conductor
starts again at 01:10. `oneshot-window.timer` fires every ten minutes and two minutes after boot,
and `scripts/window.sh apply` starts or stops the conductor to match. A start outside the window
is skipped by the unit's `ExecCondition`, so a reboot at night does not bring it up. The stop is the
usual `SIGTERM`: in-flight runs reach a journal checkpoint and resume when the window opens again.
The board is not windowed.

## Odoo

`ODOO_URL` (the XML-RPC endpoint, e.g. `http://host:8069/xmlrpc/2`), `ODOO_DB`, `ODOO_USERNAME` and
`ODOO_PASSWORD` go into the generated `hrdb/local_settings.py`. `USE_ODOO` is `True` only when all
four are set. Re-run `node scripts/provision-seed.cjs --only settings --env-file ...` after changing them.

## Oneshot Board — the operator UI

The board (github.com/HassamAzam/oneshot-board) is the one operator UI on this server; the old
fleet dashboard on `:8787` is retired. It shows sessions, agents, skills, tool calls, transcripts,
interventions, screenshots and videos from its own database (written by the collector), and
everything the dashboard showed, read from `state/` by `scripts/board-feed.ts` in this checkout:
the fleet strip and the in-flight / waiting / finished lists (`/live`, and the strip on `/`), a
run's conductor view (`/run/<iid>`), the transcript tail (`/run/<iid>/tail`), the full
transcript report (`/run/<iid>/report`), the stats (`/stats`), the JSON (`/api/state`,
`/api/stats`) and run artifacts (`/artifacts/<iid>/<file>`). The same board app runs a second
time on `:3101` as Oneshot Solo's board (Solo's `docs/SERVER-SETUP.md`).

| Port | What | Unit |
|---|---|---|
| 3100 | Oneshot board | `oneshot-board` (+ `oneshot-board-collector`) |
| 3101 | Oneshot Solo board | `oneshot-solo-board` (Solo's) |
| 8787 | retired fleet dashboard — nothing listens | removed |
| 8788 | retired Solo dashboard — nothing listens | removed |

The collector and the board share this machine and this Postgres. The collector writes
straight to the board's database, so there is no network write path and no ingest token. The
only port the LAN sees is the board's `:3100`, behind its own logins. Postgres stays on
loopback (Ubuntu's default); the setup script warns if `listen_addresses` is anything else.

In `/etc/oneshot/oneshot.env`:

```sh
ONESHOT_BOARD=1
BOARD_SESSION_SECRET=<openssl rand -hex 32>
BOARD_REF=self-host        # a branch name, not a tag or sha; only while it is unmerged; default main
# optional: BOARD_PORT=3100  BOARD_DB_NAME=oneshot_board  BOARD_RETENTION_DAYS=90
#           BOARD_MEDIA_DIR=/srv/oneshot-board/media  BOARD_OPERATOR=server-1
```

Re-run the setup script, add a login (the first one is the admin; it prompts for the
password), and open the port if ufw is on:

```sh
sudo /srv/oneshot/scripts/setup-server.sh --start
sudo -u oneshot -H bash -c 'cd /srv/oneshot-board/web && set -a && . /etc/oneshot/board.env && npm run user:add -- <username>'
sudo ufw allow 3100/tcp
```

Open `http://<server-ip>:3100`. The script writes `/etc/oneshot/board.env` (mode 600) from the
main env file: `DATABASE_URL` and `BOARD_DATABASE_URL` (the same `127.0.0.1` URL, built from
`DB_USER`/`DB_PASSWORD`), `SESSION_SECRET`, `RETENTION_DAYS`, `PORT`, `BOARD_MEDIA_DIR`,
`BOARD_FLAVOR=oneshot`, `BOARD_HARNESS_HOME=/srv/oneshot` and `BOARD_HARNESS_ENV_FILE` (where the
feed runs and the env it loads), `BOARD_DASHBOARD_USERS` (`/srv/oneshot/state/dashboard-users.json`),
`BOARD_API_TOKEN` (= `ONESHOT_DASHBOARD_TOKEN`) and `BOARD_OPERATOR`. Edit the main file and
re-run; never this one. Two units run it:

- `oneshot-board`: `next start` on `0.0.0.0:$BOARD_PORT`. It prunes old transcript lines and
  tool bodies once a day (`RETENTION_DAYS`) and serves media from `BOARD_MEDIA_DIR`.
- `oneshot-board-collector`: `scripts/board/index.mjs` in `/srv/oneshot`. It runs all day, not
  just inside the run window, and writes `state/` to the board's database every 60s.

To upgrade the board:

```sh
sudo -u oneshot -H bash -c 'git -C /srv/oneshot-board fetch && git -C /srv/oneshot-board checkout <BOARD_REF> && git -C /srv/oneshot-board pull'
sudo /srv/oneshot/scripts/setup-server.sh
```

The script rebuilds, applies the schema and restarts. The board's history is the
`oneshot_board` database plus the media directory. Back up both:

```sh
sudo -u postgres pg_dump -Fc oneshot_board > board.dump
sudo tar -C /srv/oneshot-board -czf board-media.tgz media
```

If the repo is private, the clone needs credentials. Clone it once as `oneshot` and the script
uses that checkout:
`sudo -u oneshot -H git clone --branch <BOARD_REF> <url> /srv/oneshot-board`.

## Disk

A blocked or parked run keeps its database copy, about one baseline each, until the run finishes
or `rundb sweep --drop` removes it. Size the disk for the concurrency plus the parked runs you
expect, and prefer a copy-on-write filesystem for `/var/lib/postgresql` (XFS with
`reflink=1`, or Btrfs). There, `CREATE DATABASE ... TEMPLATE` copies are cheap.

## Day two

```sh
sudo systemctl status oneshot-conductor oneshot-board oneshot-board-collector
journalctl -u oneshot-conductor -f
journalctl -u oneshot-board -f                      # the board, and its feed's failures
sudo -u oneshot -H bash -c 'cd /srv/oneshot && npm run doctor'
sudo -u oneshot -H bash -c 'cd /srv/oneshot && npm run --silent board:feed -- fleet'   # what /live draws
sudo -u oneshot -H bash -c 'cd /srv/oneshot && node scripts/app.cjs rundb status'
sudo -u oneshot -H bash -c 'cd /srv/oneshot && node scripts/app.cjs rundb sweep'     # add --drop to delete
sudo /srv/oneshot/scripts/setup-server.sh --check
curl -u anyone:$ONESHOT_DASHBOARD_TOKEN http://172.30.1.64:3100/api/state
```

The conductor unit stops with `SIGTERM`, `KillMode=mixed` and `TimeoutStopSec=2h`, so a restart
lets in-flight runs reach a journal checkpoint first. Runs resume from their journals at the next
boot. The board listens on `0.0.0.0:$BOARD_PORT` (3100). Put it behind the firewall or a reverse
proxy with TLS.

**Accounts.** People sign in at `http://172.30.1.64:3100/login` with either kind of account; there
is no signup.

- A board account (roles, per-account exceptions, the Access page; see the board's README):
  `sudo -u oneshot -H bash -c 'cd /srv/oneshot-board/web && set -a && . /etc/oneshot/board.env && npm run user:add -- <username>'`.
- A dashboard account, from `state/dashboard-users.json` (scrypt hashes, mode 0600), the same file
  the retired dashboard used, so its accounts carry over. They get the role
  `BOARD_DASHBOARD_USERS_ROLE` (default `admin`). The board re-reads the file when it changes:

```bash
sudo -u oneshot -H bash -c 'cd /srv/oneshot && npm run --silent dashboard-user -- add <username>'
sudo -u oneshot -H bash -c 'cd /srv/oneshot && npm run --silent dashboard-user -- remove <username>'
sudo -u oneshot -H bash -c 'cd /srv/oneshot && npm run --silent dashboard-user -- list'
```

Sessions last 12 hours and are signed with `BOARD_SESSION_SECRET`, so changing it signs everyone
out. Five wrong passwords for one account lock it for 15 minutes. Scripts can still pass
`ONESHOT_DASHBOARD_TOKEN` as a Basic-auth password.

## Git, GitLab tools and Django tests inside a phase session

A phase session's environment is an allowlist and carries no GitLab token. Three things make a
session work on the server anyway; `setup-server.sh` and the conductor set all three up.

- **git over https.** `setup-server.sh` points `credential.<origin>.helper` at
  `scripts/git-credential-oneshot.cjs`, which answers git with the token from the environment
  (the conductor) or from `/srv/oneshot/.env` (everything the conductor starts). The token is
  never in a session's environment, and `hooks/git-guard.cjs` refuses `git credential …` from a
  session. Check it as a session would see it, from an empty environment:
  `sudo -u oneshot -H env -i HOME=/home/oneshot PATH=/usr/bin:/bin git -C /srv/erp ls-remote origin HEAD`.
- **GitLab MCP tools.** `npm run deps:verify` must print `server serves tools a session accepts`.
  It fails when the hoisted `zod` is 4.x (`npm ls zod`): `@zereight/mcp-gitlab` then lists every
  tool with an empty schema and the Claude CLI discards the whole list, while still reporting the
  server `connected`. `package.json` pins zod 3; `npm ci` restores it. The conductor runs the same
  probe at boot and logs `gitlab mcp …` either way.
- **Django tests.** The app repo's `hrdb/test_settings.py` hardcodes a `postgres` superuser the
  server does not have. Every worktree is seeded with `hrdb/test_settings_oneshot.py` (from
  `config/erp/test_settings.template.py`): the same settings on the connection in
  `hrdb/local_settings.py`, so `manage.py test … --settings=hrdb.test_settings_oneshot --noinput`
  runs as the `oneshot` role (which needs `CREATEDB`) against a test database of the run's own.
