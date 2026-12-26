# Point Blank web port

Standalone Docker hosting, HTTPS and backup instructions: [deploy/README.md](deploy/README.md).

Read this in Portuguese: [README.pt-BR.md](README.pt-BR.md).

A web port of Point Blank (the Point Blank Cross client) for the browser. The client is TypeScript + Vite + three.js + Rapier. The server (`server`) speaks the original binary protocol and uses Postgres. Matches use client-server WebSockets. The server handles match simulation, login, lobby, rooms, items and progression.

> **Legal notice.** This repository contains only our code: client, server, database schema and scripts. It has no assets, no executable and no extracted game data. The code of this project is licensed under the [MIT License](LICENSE).
>
> **Point Blank, its assets, its network protocol and its game data belong to Zepetto and are not covered by the MIT license.** This also applies to `server/runtime/Config/` and `server/runtime/Data/`, which contain game data kept as is.
>
> Use the project with a client you have the right to use. Do not publish extracted assets. This project is not affiliated with or endorsed by Zepetto.

## Bev Deploy

Kubernetes deployment for `https://pb.bevsoft.com`, namespace `pb`: see [deployment and operations](k8s/README.md). The standalone Docker setup remains available under `deploy/`.

## Guest and Bevsoft accounts

New players choose an available name, then PB creates a guest account automatically. Returning players resume their existing account without choosing a name again. The server assigns the player ID and stores the profile, inventory, loadouts and progression in the same database tables used by registered players. A host-only, HttpOnly guest cookie remembers this browser for up to one year; clearing it loses access to an unlinked guest.

The lobby's **Link Bevsoft** button offers optional shared sign-in with the explanation: Sign in with Bevsoft to keep your progress across multiple devices. The name screen also retains access to existing local PB accounts. First-time Bevsoft sign-in links the current guest to the verified Bevsoft user without changing its player ID or progress. If that Bevsoft user already has a PB profile, sign-in opens that profile and preserves the guest separately. Profiles are never merged automatically. Once linked, the guest credential is retired.

Set `PB_SHARED_AUTH_URL` to the shared Better Auth service (production: `https://auth.bevsoft.com`); `PB_SHARED_AUTH_COOKIE_PREFIX` defaults to `better-auth`. The auth service must allow the PB frontend origin as a callback and issue cookies that reach the PB host, as with EK. PB verifies the session with the service; it does not need the auth signing secret. Localhost requires a local auth service or suitable local cookie setup. Without this setting, guest play and existing PB logins remain available.

The server creates the `player_web_identity` mapping table and a case-insensitive unique nickname index at startup. New accounts require a name; the database atomically rejects duplicate names. Existing player IDs, names and progress remain intact. `/api/session` resumes a verified Bevsoft session, a saved local PB login, or the browser's guest, in that order. `/api/guest` can resume guest play if the shared service is unavailable. Both routes are rate limited, validate origins, and return uncached game tokens; guest credentials are hashed in the database.

Verification: `node --test test/sharedAuth.test.ts` in `server/` checks shared-session validation and cookie behavior. `test/guest.live.ts` exercises real PostgreSQL storage, linking races, bans, and the PB Auth/Game lobby protocol; it requires a disposable database named `pb_guest_test`, `PB_GUEST_TEST_DB=1`, `PB_DB_URL`, and `PB_NO_TCP=1`. Run it with `node --experimental-transform-types --test test/guest.live.ts`. The local browser scenario is `scripts/dev/test-guest-entry.mjs`; use `server/test/guest-ui.fixture.mjs`, Vite on port 18001, the backend on 8090, and the fixture auth URL `http://127.0.0.1:18440`. Playwright must be installed or selected with `PB_PLAYWRIGHT_MODULE`. These fixtures never contact the live Bevsoft account service.

## Requirements

| Item | Notes |
|---|---|
| Node.js 22.18 or newer | The server runs `.ts` files directly (type stripping). Tested with Node 24. |
| npm | Comes with Node. |
| Git | To clone the two repositories. |
| Docker | Docker Desktop (Windows/macOS) or Docker Engine. Runs Postgres 16 on `127.0.0.1:5433`. Must be running before `dev:all`. |
| Point Blank Cross client | A folder named `PBCross`, with `PointBlank.exe` and `Pack/`. You need your own copy of the client. |
| Python 3 + `capstone` | Only for the reverse-engineering tools in `pb-extract-tools`. Not needed to play. |

ffmpeg comes with `npm install` (the `ffmpeg-static` package). Do not install it separately.

## Getting the client

This repository does not include the Point Blank client. Its files belong to Zepetto. To get a copy, search YouTube for `PointBlank Cross` and find an installation you have the right to use. Place it at `Clients/PBCross` (step 3). No download links are given here.

## Folder layout

You need two folders side by side:

```
projects-folder/
├── point-blank-webport/     this repository
│   └── Clients/PBCross/     your client (created by you, git-ignored)
└── pb-extract-tools/        asset exporter (another repository)
```

Steps 1 and 2 run in `projects-folder/`. From step 3 on, the current directory is `point-blank-webport/`.

## Step by step, from scratch

**1. Clone both repositories**

```sh
git clone https://github.com/LeandroDettmer/point-blank-webport point-blank-webport
git clone https://github.com/LeandroDettmer/pb-extract-tools-public pb-extract-tools
```

**2. Install the dependencies**

```sh
cd point-blank-webport
npm install
npm --prefix server install
npm --prefix ../pb-extract-tools install
```

**3. Place the client**

Copy your Point Blank Cross installation to `point-blank-webport/Clients/PBCross/`. The file `Clients/PBCross/PointBlank.exe` must exist. The folder name must be exactly `PBCross`. If the client is somewhere else, point the `PB_CLIENTS` variable to it (the folder that contains `PBCross`), for example `set PB_CLIENTS=D:\Games\Clients` (Windows cmd) or `export PB_CLIENTS=/path/to/Clients` (bash), in the same terminal where you run `npm run pbx`.

**4. Check the environment**

```sh
npm run pbx -- doctor
```

Shows Node, dependencies, ffmpeg, the client found, and which command groups can run. Check that Point Blank Cross shows as found.

**5. Generate the assets**

```sh
npm run pbx -- export all --client cross --dry-run   # lists the steps and writes nothing
npm run pbx -- export all --client cross             # runs the steps in order
```

- Time and size: about 20-25 minutes for the Cross client (21 minutes measured on one machine). The assets take about 5 GB in `public/assets/`, and the exporter keeps about 2 GB of snapshots in `.asset-snapshots/`. You can delete `.asset-snapshots/` to free the space.
- Output: `public/assets/` and `extracted/`. Both are git-ignored. The client is only read, never modified.
- The `titles` and `headgear` steps read the server data bundled in this repository (`server/runtime/` and `db/init/001_init.sql`). They need no other server folder.
- Steps that need a missing client are skipped and listed in the summary.
- If a step fails, `pbx` shows its name. Fix the cause and resume with `npm run pbx -- export all --client cross --from <step>`.
- Full help: `npm run pbx -- help`. Exporter documentation: the README of `pb-extract-tools`.

**6. Configure the server (optional)**

The defaults already work with the Docker setup in the next step. To change something, copy the template and edit it:

```sh
cp server/.env.example server/.env.local
```

The [Environment variables](#environment-variables) section explains each one.

**7. Start the stack**

```sh
npm run dev:all
```

The command:

- starts Postgres with Docker (`db/docker-compose.yml`). If the volume does not exist yet (first start), the database is created from `db/init/001_init.sql`: schema and game data, no accounts;
- starts the server (ports 39290, 39291-39293 and 8090);
- starts Vite (port 8000).

The server restarts by itself when `server/src` or `server/runtime/Config` changes. `Ctrl+C` stops everything. `npm run dev:all:nowatch` turns off this watching. `npm run status` shows which ports are in use.

**8. Enter the game**

1. Open http://localhost:8000.
2. Create an account on the game's registration screen. Or through the API:

   ```sh
   curl -X POST http://localhost:8090/api/register -H "content-type: application/json" -d '{"username":"player1","password":"secret1"}'
   curl -X POST http://localhost:8090/api/login    -H "content-type: application/json" -d '{"username":"player1","password":"secret1"}'
   ```

3. Username: 4 to 16 characters (letters, numbers and `_`). Password: 6 to 64 characters.
4. Create a room in bot mode (room with AI) and play against the bots.

The database starts with no accounts. There is no ready-made test user: the first account is the one you create.

**Resetting the database.** `db/init/001_init.sql` only runs when the volume `pbwebport_pb-postgres-data` (or the volume of the project name you use) is empty. To start from scratch, stop the server and remove the volume:

```sh
cd db
docker compose -p pbwebport down -v   # deletes the volume: accounts, characters and progress
cd ..
npm run dev:all                    # recreates the database from db/init/001_init.sql
```

If you started the compose file with another project name (`-p`), use the same name in `down -v`. `docker volume ls` lists the volumes.

## Game modes and online play

Modes you can create in a room:

| Mode | Notes |
|---|---|
| Deathmatch | Team deathmatch with a kill limit. Sniper, Shotgun and Knuckle variants. |
| Bomb Mission | Rounds. The attackers plant the C4 at site A or B, the defenders defuse it. A round ends by detonation, defuse, wipe or time. Sniper, Shotgun and Knuckle variants. |
| Sabotage (Destroy) | Rounds. Each team attacks the other team's objective (generator, helicopter). Both objectives' HP bars show on the HUD. Breakdown and Helispot. Sniper, Shotgun and Knuckle variants. |
| Defence | Rounds. One side defends its objectives. |
| HeadHunter | Only headshots kill. |
| Chaos | One body shot kills. |
| Bot room | You and your team against AI bots, up to 8 vs 8. |

Rooms with the team-swap flag switch sides at half of the rounds, as in the original.

How an online match runs:

- **The backend hosts the match.** Every player connects to `/match` over WebSocket. The TypeScript match core (`src/host/matchCore.ts`) runs on the server.
- **The server owns player HP and kills.** It validates damage against weapon limits and handles respawns, rounds, scores and rewards. It checks reported movement and shot positions against speed limits, position history and map collision. Human movement is still simulated in the client.
- **The server runs online bots.** It owns their seats, navigation, combat, respawns and objectives. Browsers render their updates; changing the room leader leaves the simulation on the server.
- **The bomb timer stays on the server.** Players who join late receive the same countdown.


## Environment variables

The server reads `server/.env.local` (if it exists) and then the environment variables. An environment variable wins over the file. All of them are optional. The full list with comments is in `server/.env.example`.

| Variable | Default | Purpose |
|---|---|---|
| `PB_DB_HOST` | `127.0.0.1` | Postgres host. |
| `PB_DB_PORT` | `5433` | Postgres port. Must match the port published by Docker. |
| `PB_DB_NAME` | `pb` | Database name. |
| `PB_DB_USER` / `PB_DB_PASS` | `postgres` / `postgres` | User and password. For local use only. |
| `PB_DB_URL` | empty | Full URL (`postgres://user:password@host:port/database`). Replaces host, port, name, user and password. |
| `PB_DB_SSL` / `PB_DB_SSL_STRICT` | `0` / `1` | `1` turns on TLS to Postgres (hosted databases). `PB_DB_SSL_STRICT=1` also checks the certificate. |
| `PB_WEB_PORT` | `8090` | Port of the web front (`/tcp`, `/match`, `/api`, `/health`). |
| `PB_ADVERTISE_HOST` | empty | Host that the server list sends to the client. Empty uses the database host (`127.0.0.1`). Set your LAN IP if another machine will play. |

To change the Postgres port, change it in both places: `PB_DB_PORT` in the Docker environment (`dev:all` runs the compose file from `db/`, so use a `db/.env` file or a shell variable) and `PB_DB_PORT` in `server/.env.local`.

Development variables used by the scripts (you do not need to set them):

- `PB_TOOLS`: path to `pb-extract-tools`. Default: the sibling folder `../pb-extract-tools`.
- `PB_CLIENTS`: folder that contains `PBCross`. Default: `Clients/` at the root of the repository.

## Common problems

- **Port in use** (8000, 8090, 39290-39293 or 5433). Run `npm run status` to see who uses it. `dev:all` stops old processes of this repository. If the port belongs to another program, it stops and warns you: close that program or change the port.
- **`docker compose failed`**. Docker is not running. Open Docker Desktop, wait for it to start, and run `npm run dev:all` again.
- **Postgres does not start on 5433** because another database uses the port. Change `PB_DB_PORT` (see above).
- **`pbx doctor` does not find Point Blank Cross**. The folder has another name or is outside `Clients/`. Rename it to `PBCross` or set `PB_CLIENTS`.
- **The game opens with empty screens or 404 files**. An export step failed or was skipped. Check the `pbx` summary and run again with `--from`.
- **`ffmpeg` missing or `ffmpeg-static` without a binary**. The package downloads the binary during `npm install`. If the download failed (network or proxy), run `npm install` again.
- **`ERR_UNKNOWN_FILE_EXTENSION` with `.ts`**. Your Node is older than 22.18. Update it.

## Tests

```sh
npm run typecheck            # client types
npm --prefix server run typecheck  # server types
npm --prefix server test           # server tests (some need Postgres running)
npm run test:net             # client protocol tests
npm run test:match             # server match integration and core tests
```

The smoke scripts in `scripts/dev/` and `src/**/dev/` import client code. Some of them need the generated assets.

### Keeping local checks small

- During edits, run the affected suite first. For example, use `npm run test:movement` for movement logic. When several agents share a checkout, have one run the final build after the edits land. Concurrent builds write to the same `dist/`.
- Both `npm run build` and `npm run build:prod` already check client types. A separate client typecheck immediately before either build repeats work. Keep the server typecheck for server changes.
- For a production bundle check, use `npm run build:prod`. It leaves the bulk of `public/assets/` out of `dist/`. Use `npm run build` when testing a self-contained local preview with generated assets.
- Before a full export, inspect the cache decisions with `npm run pbx -- export all --client cross --dry-run`. Substitute your client key. On a busy machine, try `PB_JOBS=2 npm run pbx -- export all --client cross --jobs 1` in a POSIX shell. This runs one pipeline step at a time and requests two workers from tools that honor `PB_JOBS`. Lower concurrency can increase elapsed time.

## Repository layout

| Path | What it is |
|---|---|
| `package.json`, `index.html`, `vite.config.ts`, `tsconfig.json` | client: dependencies, scripts (`dev:all`, `pbx`, `status`, `test:net`) and build |
| `src/` | client: game, weapons, lobby, HUD, network, shared match core |
| `public/` | static files of the client. `public/assets/` is generated by `pbx` (git-ignored) |
| `scripts/` | `dev-all.mjs` (supervisor), `pbx.mjs` (starts the exporter), smoke scripts |
| `server/` | server (its own project): `src/` (Auth and Game TCP, WebSocket web front and `/api`, Postgres), `test/`, `tools/`, `package.json` |
| `server/runtime/` | configuration and data the server reads (`Config/`, `Data/`). Game data, see the legal notice |
| `server/.env.example` | template of the server environment variables |
| `db/` | `docker-compose.yml` (Postgres only) and `init/001_init.sql` (schema and game data, created on the first start of the volume) |
| `docs/ARCHITECTURE.md` | overview: client, server, database and matches |

## Ports

| Port | What it is |
|---|---|
| 8000 | game (Vite, in development) |
| 8090 | web front: `/tcp` and `/match` (WebSocket), `/api/register`, `/api/login`, `/health` (HTTP) |
| 39290 | Auth (client TCP protocol) |
| 39291-39293 | Game, one per channel (TCP) |
| 5433 | Postgres (Docker, `127.0.0.1` only) |

## Other clients

The tools and the game were built and tested against Point Blank Cross. Other Point Blank clients use the same i3Engine formats, so they can be supported by adapting the tools in `pb-extract-tools` and the game code. AI coding assistants can help a lot with this: point them at this README, the `pbx` exporter commands, the pack formats and your client folder.

## License

The code of this project: MIT, see [LICENSE](LICENSE). Point Blank, its assets, protocol and game data: Zepetto, outside the MIT license (see the notice at the top).

## Local security changes

Listeners bind to loopback by default. To accept remote browser players, explicitly set `PB_WEB_HOST` and `PB_VITE_HOST`, and set `PB_WEB_ORIGINS` to the exact frontend origin. A configured origin list replaces local development exceptions. Use HTTPS and a production frontend build for remote play. Set `VITE_API_URL` to the HTTPS backend origin and `VITE_GW_URL` to its WSS origin. Keep raw game TCP listeners private or disable them with `PB_NO_TCP=1`.

`PB_DB_SSL=1` now verifies the database certificate by default. `PB_DEV_OPS=1` is required to enable development battle commands. Malformed HTTP targets return 400 instead of crashing the backend.
