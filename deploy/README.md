# Host a private Point Blank playtest with Docker

This runs the production frontend, Node backend and PostgreSQL on one Linux Docker host. Caddy supplies HTTPS. The backend hosts the match simulation, accounts, rooms and persistent progress. Browsers connect over HTTPS and WebSockets; the room leader’s client still simulates AI seats.

Start with desktop Chrome, NStation, Death Match and two to four friends. Other maps/modes and the full catalog have not passed this playtest. The native away timer returns inactive players to the room after 60 seconds. Server restarts interrupt matches; deploy between sessions. Use one backend replica: rooms and matches are in process memory.

## 1. Prepare files and configuration

Install Docker Engine with Compose on the host. Copy this repository's code and your converted `portable/assets/` directory to the host. Preserve its relative symlinks (`cross`, `ui/cross`, `sfx/cross`, `config`). Do not copy or execute the original Windows programs. Assets are mounted read-only and are excluded from application images.

From the repository root:

```sh
cp deploy/env.example deploy/.env
chmod 600 deploy/.env
```

Edit `deploy/.env`: set `PB_DOMAIN` to your hostname, `PB_ORIGIN` to `https://` plus that hostname, `PB_ASSETS_DIR` to the absolute converted asset directory, and `PB_DB_PASSWORD` to a unique random password. Keep `PB_BIND_HOST=127.0.0.1`. The example values are not deployable credentials. Point the hostname's DNS to this host. Open TCP 80 and 443 for Caddy. PostgreSQL, backend port 8090 and the old raw game TCP ports stay private.

## 2. Build and start

```sh
docker build -f deploy/Dockerfile --target backend -t pb-friends-backend:local .
docker build -f deploy/Dockerfile --target frontend -t pb-friends-frontend:local .
docker compose --env-file deploy/.env -f deploy/compose.yaml config --quiet
docker compose --env-file deploy/.env -f deploy/compose.yaml --profile public up -d --wait
```

Caddy stores certificate state in named volumes. PostgreSQL initializes its schema on the first empty volume and preserves accounts across container restarts. `docker compose down` preserves volumes; **do not add `-v`** to a normal stop or upgrade.

For loopback testing without HTTPS, set `PB_ORIGIN=http://localhost:18800` and omit `--profile public`. The normal local development instance on port 8000 is separate from this stack.

## 3. Verify before sharing

With server dependencies installed locally, run the read-only deployment check:

```sh
node deploy/check.mjs https://YOUR_HOSTNAME
```

It checks database readiness, the production bundle, actual map bytes, missing-file behavior, allowed WebSocket upgrades and refusal of untrusted origins. `/health` is process liveness; `/ready` includes PostgreSQL. A healthy HTTP server does not prove gameplay.

Have two accounts connect from different networks (for example home Wi-Fi and a phone hotspot). Join Server 1, Channel 1 and the same NStation Death Match room. The guest selects Ready; the leader selects Start. Check both players moving, firing, kills, respawn, Options/Cancel, Exit, result screens and a rematch. Set a room password if you want to restrict joining.

Local measurements do not establish internet ping, Wi-Fi stability or frame rate on other computers. Repeat the gameplay checks from another network before inviting a larger group.

## 4. Operate and back up

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml ps
docker compose --env-file deploy/.env -f deploy/compose.yaml logs --tail=100 backend
./deploy/backup.sh .env
```

`backup.sh` resolves `.env` relative to `deploy/`, writes a private PostgreSQL custom-format dump to `deploy/backups/` and removes a failed partial dump. Copy backups to another machine and retain several versions. Schedule this command with your host's normal scheduler. Certificate volumes are separate from database backups.

To test a backup without overwriting progress, restore into a new scratch database:

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T postgres createdb -U pb pb_restore_check
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T postgres pg_restore -U pb -d pb_restore_check --no-owner < deploy/backups/YOUR_BACKUP.dump
docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T postgres psql -U pb -d pb_restore_check -c 'SELECT count(*) FROM accounts;'
```

For disaster recovery, keep the old volume, create a fresh stack/database, restore the dump there, verify it, then switch service to it. Do not experiment with `pg_restore --clean` against the live database.

Build updated images before a scheduled restart, take a backup, and run `up -d`. Keep the previous image tag/digest for rollback. Do not horizontally scale or use rolling overlap for the backend; startup resets stale online flags under the single-process ownership assumption. Compose uses the stable project name `pb`; for an isolated test stack, override `COMPOSE_PROJECT_NAME` consistently for every command, including backups.

## Current scope

The initial playtest target is NStation Death Match. Verify other maps and modes before relying on them for a longer session. The backend owns player HP, kills and match state; AI seats still run in the leader’s client, and movement and shot positions are not fully validated on the server.
