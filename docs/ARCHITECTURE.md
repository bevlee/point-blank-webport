# Architecture

Overview of how the parts talk to each other. To run the project, see the [README](../README.md).

## Parts

```
browser (client, src)
   │  WebSocket  ws://<host>:8090/tcp?target=auth|game1|game2|game3   (PB protocol bytes)
   │  WebSocket  ws://<host>:8090/match?room=...&slot=...             (match datagrams)
   │  HTTP       /api/register, /api/login                            (account, no PB protocol)
   ▼
server (server)  ──── Postgres 16 (db/)
   ├─ Auth   (TCP 39290; also via /tcp?target=auth)
   ├─ Game   (TCP 39291-39293, one per channel; also via /tcp?target=game1..3)
   └─ web front (8090): /tcp, /match, /api, /health

Match simulation (server/src/match/serverMatch.ts)
   one MatchCore (src/host/matchCore.ts) per running battle
   all players connect to /match, including the room leader
```

The browser cannot open TCP. All PB traffic goes through a WebSocket on the web front. The TCP server stays available for native clients.

## Client (`src`)

| Folder | Contents |
|---|---|
| `boot.ts`, `main.ts`, `game/game.ts` | start-up, game loop, lobby and battle screens |
| `game/`, `weapons/`, `gameplay/` | character, weapons, grenades, damage, movement (character controller) |
| `game/pbHud/` | match HUD (scoreboard, ammo, radar, warnings) |
| `lobby/` | lobby: screens (`screens`, `screensCross`), state (`state`), room rules (`core`) |
| `net/` | WebSocket connection, framing and cipher of the protocol (`cmess.ts`, `packet.ts`), one client per topic (login, room, clan, friends, shop, missions) |
| `host/` | Shared match core and data, executed by the server |
| `render/` | three.js: materials, compressed textures, lighting |
| `ui/` | account and room screens in web mode |

The assets (models, textures, sounds, maps) are not in the repository. The `pbx` export generates them in `public/assets/`.

## Server (`server/src`)

| File or folder | Contents |
|---|---|
| `main.ts` | starts Auth, Game and the web front in one process |
| `config.ts` | reads `server/runtime/Config/Settings.ini`, `server/runtime/Data/ServerConfig.json` and `server/.env.local` / environment variables |
| `auth/` | Auth: login, server and channel list, entry token |
| `game/` | Game: channels, lobby, rooms (`roomModel.ts`, `roomHandlers.ts`), inventory, shop, clan, missions, votes, chat and reports |
| `web/` | web front: `/tcp` (WebSocket to TCP), `/match`, `/api` (accounts, with bcrypt), `/health` |
| `net/tcpSession.ts` | framing and cipher of one PB session, same for Auth and Game |
| `shared/` | Postgres access (`db.ts`, `dao.ts`), static data (`data.ts`, `shop.ts`, `items.ts`) |

The game data the server reads at start-up lives in `server/runtime/`. The database stores accounts, characters, inventory and progress. The `system_*` tables store configuration (shop, missions, titles, channels) and come from `db/init/001_init.sql`.

## Protocol

The protocol is the original Point Blank binary protocol. Each packet has an opcode header and a sequence number. The cipher and framing are in `src/net/cmess.ts` (client) and `server/src/net/tcpSession.ts` (server). Both use the same cipher code, and the vector tests in `src/net/test/` check that they stay compatible. The opcodes are in `src/net/opcodes.ts`.

Login flow: connection, `CONNECT_ACK` (session key), login on Auth, switch to Game, channel choice, lobby. After that: room, match and result.

## Database

- Postgres 16 in Docker (`db/docker-compose.yml`), port 5433 on `127.0.0.1`.
- `db/init/001_init.sql` loads when the volume is empty (first start). It contains the schema and game data (shop, maps, missions, titles, channels), with no accounts or progress. To change the schema or the data, generate a new init from the database and test it on a clean start. To reset, run `docker compose down -v`.
- The database has no test user. Accounts are created through registration.

## Server-hosted match

The match core (`src/host/matchCore.ts`) runs in the server process: one core per running battle (`server/src/match/serverMatch.ts`). Every player, the leader included, opens one WebSocket to `/match` with a signed battle ticket (`src/net/serverMatch.ts`). Game feeds the core the respawns, the start and the end of the battle.

The server owns movement, shots, HP, deaths, ammunition, prop destruction and thrown explosives. Human clients send input and combat intent; the server derives origins and damage from its simulation and catalog. Legacy client damage reports are ignored in hosted matches. The owner receives exact HP; recipient filtering preserves the existing observer/team HP policy. Deaths go directly to Game through `fromServerMatch`.

### Who decides what

| Fact | Decided by | Authority/check |
|---|---|---|
| Damage, HP, deaths, kills, score | server | `CombatWorld` traces and `MatchCore.serverHit` applies room rules |
| Bomb plant / defuse | server | objective hold time, site and side checked by the core; human 5156 / 5158 ignored unless `PB_DEV_OPS=1` |
| Shot origin, spread and hit | server | authoritative eye, server randomness, bounded victim history and world collision |
| Objective hits | server | traced prop ownership and room objective/team rules |
| Grenade trajectories and blasts | server | projectile simulation, fuse and blast line of sight |
| Weapon pickups | server | proximity, one-use drop ledger, exact server ammo transfer |
| Position | server | fixed 60 Hz simulation, collision and server-selected spawns |
| Self-inflicted deaths | server | recent enemy damage receives existing suicide credit |
| Ammo, reloads, fire timing | server | `ServerArsenal` inventory and clocks |
| Enemy replication | server | per-recipient visibility before serialization; hidden actors removed locally |
| Bots, round clock, room settings | server; the leader only picks settings | server bot simulation and Game room state |

Server-confirmed kills, deaths, assists, bomb objectives and final match outcomes enter `recordProgressEvent` in `server/src/game/progress.ts`. Normal match counters update independently of quest eligibility. The quest matcher checks only the active card's objectives; it applies map, weapon and enemy filters and sends the existing 2359 progress messages only when an objective advances. Each kill can advance several matching objectives. Headshot eligibility is checked per victim, and free-for-all enemies are identified independently of team or slot parity. The existing bot-mode exclusion remains in place.

Quest selection, purchase and deletion are locked from loading until the player leaves the battle, preserving the activation snapshot. A confirmed death is consumed once by the combat-to-Game boundary, and a final outcome is applied once per match slot. Free-for-all outcomes use the highest-scoring player identity; tied leaders produce a draw. Final match settlement saves the mission snapshot and lifetime/season counters and pushes the existing 2369 profile record. Leave or disconnect expiry settles earned objectives and counters before clearing the slot, records an abandonment, and does not award a win/loss quest for leaving. No accuracy counters or new HTTP endpoint are involved.

Progress uses the existing database persistence and reward pipeline. Database writes are asynchronous and are not an atomic match-result transaction or a crash-recoverable event journal; duplicate protection here covers the running match, not replay after a process failure. Full crash recovery and transactional reward settlement remain separate work.

Authority tests are in `server/test/combatAuthority.test.ts`, `combatWorld.test.ts`, `serverProps.test.ts`, `playerMovement.test.ts` and `src/net/test/serverMatch.test.ts`. The core's legacy geometry/mission tests remain useful for its trusted bot path and objective rules.

A WebSocket is TCP: a lost packet holds back the ones behind it. State frames may be dropped under backpressure; event frames are retained. A dropped client link reconnects to the server without moving the match core. Room leadership changes affect room controls. The match simulation continues on the server.


Online AI runs in `server/src/match/serverBots.ts` at 25 Hz. The server allocates free seats by team, reads the map's `navgraph.bin` and collision data, and chooses movement and shots using the existing AI difficulty table. Bot records enter `MatchCore` as internal participants, so their hits use the same damage and geometry checks as human hits. Bots respawn in deathmatch, reset between rounds, attack objectives, and hold plant or defuse actions through the core's mission validation. Game receives bot kills and objective completions directly for scoring and round results.

Browsers render online bots as remote actors. No browser can submit a record or packet header for another slot, and the room leader has the same strike limits as other players. Human joins replace bot seats. A match ending or being abandoned stops its bot simulation and server clock. The server clock checks round expiry independently of client updates.

The backend loads map and bot assets from `PB_ASSETS_DIR`. Hosted movement requires geometry and spawn metadata, as described below. Missing bot assets end an AI match with `BOTS_UNAVAILABLE` and a server log entry. Offline play continues to use the browser's `Bot` implementation.


## Server-owned player movement

`src/gameplay/moveSim.ts` contains the movement physics shared by `Player` and `server/src/match/playerMovement.ts`. The server keeps a continuous simulation for each human slot. An authenticated client sends direction keys, jump presses, walk/crouch requests, look angles and aim/fire requests through op 201 (`src/net/movement.ts`). Inputs contain no position, elapsed time, collision switch, teleport, title bonus or speed multiplier.

The server advances at 60 ticks per second using its monotonic clock. Each slot queues at most 12 inputs and consumes at most one per tick. Duplicates and old generations are ignored. A sequence can be at most 120 ahead of the last acknowledgement. A delayed server iteration advances at most 100 ms, so a process stall grants no catch-up movement budget. Missing input stops horizontal control while the server continues gravity and landing. The server decides whether the room is running and whether an objective hold blocks movement.

The server selects a spawn on the player's effective team, including a team swap. `src/gameplay/spawnPoints.ts` shares team clustering and orientation with the browser. A genuine respawn creates a new movement generation. A replaced or reconnected match link keeps its movement generation, position, current HP, dead state and inventory. On match connection loss, queued input is cleared, idle physics continues, and the character remains damageable for up to 30 seconds. Reconnecting cancels removal and sends the current health to the owner without respawning. A full Game connection loss during battle retains the account and room slot for the same 30-second grace period, cancels pending respawns, and blocks gameplay input until the authenticated Game session returns. The running browser battle attempts to restore that session. Game reconnect reuses the retained account and slot; it does not reload inventory or mission state from an older database snapshot. Deaths during the grace period follow normal scoring and mission progress, and duplicate death reports remain rejected. At expiry the player is removed through normal room cleanup. An explicit room leave or kick still removes the character immediately. A page reload does not automatically rebuild the battle screen. The server takes title effects from the account's respawn data and weapon movement percentages from the mounted weapon catalog. Aim/fire flags remain movement requests. Separate combat requests are checked against server-owned weapon timing, ammo and reload state.

The server sends op 202 snapshots at 20 Hz. A snapshot includes the input acknowledgement, generation and complete movement state. `src/gameplay/movePrediction.ts` restores that result and replays pending local inputs. The client predicts at 60 Hz, sends its newest 12 pending commands about 20 times per simulated second and retains at most 120 commands. A missing acknowledgement eventually stops prediction rather than growing the replay buffer. Rapier query updates commit prediction and replay without stepping props or grenades a second time. Camera look still responds each rendered frame.

`HostedMatch` puts server feet into `MatchCore` position history at every movement tick. Legacy reported coordinates are replaced before replication and hit checks. They cannot establish a spawn or move a player through a wall. Other browsers also receive movement snapshots when a player stops sending legacy state packets. Landing and out-of-bounds damage come from server simulation and use the existing authoritative HP and death events.

The fixed-tick input queue was chosen over accepting arbitrary client frame durations. A client must not be able to buy more simulation time by sending more packets. Newest-input retransmission was chosen over repeatedly sending the oldest pending commands because old-command retransmission built a movement backlog under loss. Input gaps can therefore be skipped and corrected rather than replayed much later.

### Collision coverage and remaining limits

The movement world contains grouped map collision and the current intact or broken prop boxes and visual meshes. Other human movement capsules stay out of queries, matching the browser's online behavior where players pass through each other. Geometry and spawn metadata are required. A missing movement world or weapon catalog ends the match with `MOVEMENT_UNAVAILABLE`; gameplay does not fall back to client-owned positions.

Prop damage and destruction now belong to the server. `ServerProps` switches collision and removes owned map panes when a prop breaks, then publishes a cumulative op 203 snapshot. Late joiners receive the same broken set. A round reset restores intact collision. Animated props, moving platforms and vehicles are not simulated as moving collision.

The backend requires `maps/index.json`, each selected map's `collision.glb`, `collision.json`, `props.json`, and `portable/weapons/weapons.json` under `PB_ASSETS_DIR`. Surface metadata preserves the browser's map collision grouping. Bot matches additionally require `navgraph.bin`.

### Verification

Run `npm run test:movement` for protocol validation, clock and queue bounds, wall/prop collision, fall damage, lifecycle and prediction recovery checks, plus the earlier trace replay tests. Run `npm run test:match`, `npm run test:net` and `npm --prefix server test` for integration coverage. Real-map replay tests require the exported Library assets.

`npm run test:movement:authority:browser` starts Vite and an account-free authenticated match fixture on ports 18016 and 18017. It attaches prediction to the actual rendered `Player`, uses normal keyboard controls, adds 70 ms each way and drops every fifth input packet. It also checks correction after a forged local teleport. The fixture uses the real match host and transport, but bypasses the account/lobby flow. It does not contact production or a database.

The browser check requires Playwright and Chromium. Set `PB_PLAYWRIGHT_MODULE` to an external Playwright `index.mjs` when needed. `PB_MOVE_TOUCH=1` uses touch-to-play entry with keyboard movement when pointer lock is unavailable; this does not test touch joystick movement. `PB_MOVE_HEADED=1` opens a visible browser. Recordings and results go under `.audit/game-verify/authority-*`.

The old trace comparison remains available for diagnostics with `PB_MOVE_SHADOW=1`. It is off by default. Those traces start from client-supplied state and never influence authoritative movement. `npm run test:movement:browser` runs the earlier diagnostic scenario. Replay CPU logs measure only replay work, not server capacity.


## Server-owned combat and visibility

Authenticated op 204 requests contain a movement generation, sequence and one action: switch, reload, fire, throw or trigger. Fire and throw carry look angles, with a heavy-attack flag for fire. They contain no origin, victim, damage or ammunition. `ServerArsenal` owns inventory, magazine/reserve counts, draw delays, fire clocks and reload completion. Duplicate and stale generations cannot repeat an action. Drops transfer the server's remaining ammunition through a one-use pickup ledger. `ServerDrops` advances toss/gravity collision and expiry against the authoritative prop world, streams trusted transforms through the existing DroppedWeapon format, and limits pickups to one metre. Client drop transforms are ignored. Op 205 reconciles the owner's weapon and ammo state. Local animations and ammo predict the action while awaiting the server acknowledgement.

`CombatWorld` traces shots from server feet and stance against the current collision world and analytic character volumes. Spread and helmet rolls use server randomness. Target positions use the nearest server history sample at half the measured round-trip time, capped at 250 ms. `MatchCore.serverHit` applies protection, team rules, defense, HP, deaths and scoring. Hosted human legacy hit, grenade-hit and fire reports cannot award damage. Server bots retain their separate trusted combat path. Owner hit confirmations and filtered shot/projectile visuals use op 206.

Thrown explosives start at the server eye and use catalog velocity, server elapsed time, shared bounce helpers and world collision. The server owns fuses, C5 triggers, mines, flash duration, healing and blast line of sight. Client explosion reports have no authority. Destroyed explosive props enqueue server blasts. Flying projectiles are bounded to 128 per room; a rejected throw preserves ammo. Round changes clear projectiles, smoke and blindness.

`MatchVisibility` filters enemy movement and legacy actor records before recipient serialization and encryption. Teammates remain visible; enemies require a clear probe from the observer to the target. Smoke and blindness restrict this check. Dead team observers receive the union of living teammates' vision. Op 207 removes hidden remote actors and hit colliders in the browser. Projectile positions are sent only to their owner or observers with point visibility; hidden projectiles receive a hide event. Shot endpoints and attacker positions are redacted when occluded. Previously received information cannot be recalled from a modified client.

### Combat fidelity and verification limits

This establishes server authority, but does not reproduce every original PB combat detail. Terrain penetration and sniper multi-target hits run on the server using the decoded rules in `src/weapons/penetration.ts`. Unknown terrain and prop materials stop bullets. Character volumes are analytic rather than animated bones, and historical rewind uses current stance. Spread uses catalog deviation and bloom rather than the full stance/ADS crosshair model. Owned single/dual modes retain separate server ammunition; timed melee strikes, secondary hits and ballistic-knife exhaustion run on the server. Dual-weapon ammo prediction and animation-duration parity still need broader visual checks. Smoke uses a conservative server sphere rather than client particle geometry. Visibility uses 360-degree line of sight, without view-cone or reveal hysteresis. Moving map collision remains unsupported.

Run `node --test server/test/combatAuthority.test.ts server/test/combatWorld.test.ts server/test/serverProps.test.ts` for ammo, clock, protocol, server damage, blocked shots/blasts, projectile, prop collision and recipient-filter checks. The hosted match integration also checks forged legacy damage, server-traced kills/scoring and reconnect survival state.

`node scripts/dev/test-combat-browser.mjs` starts the rendered online game with an authenticated loopback fixture on ports 18016/18017. It uses normal aim, touch Fire and keyboard reload/weapon selection to break a real nstation prop, reload, drop a weapon, walk into automatic pickup range and throw a grenade. Set `PB_PLAYWRIGHT_MODULE` as for the movement driver. The fixture bypasses account/lobby setup and contacts no production service. Evidence is retained under `.audit/game-verify/combat-*`. This scenario does not establish desktop pointer-lock behavior, touch joystick control, multiplayer visual reveal timing or full special-weapon parity.


### Remaining legacy message audit

Hosted matches accept requests for actions, never client claims of their results. These rules also apply to the room leader.

| Incoming path | Hosted behavior |
|---|---|
| Legacy hit, grenade-hit, fire origin, prop-break and blast reports | Human results ignored; combat simulation computes them |
| Legacy suicide / Game DEATH_REQ | Ignored; environmental/self damage and death credit come from the server |
| Game RESPAWN_REQ | First spawn, eligible timed respawn or server-marked round restart only; living-player repeats cannot refill ammo or reset a generation |
| Dead player or late spectator in a round mode | Cannot respawn until the server authorizes the next round |
| Repeated PRESTART / STARTBATTLE | Cannot move an active fighter backwards into loading states |
| Mission completion bit and packet time | Completion bit stripped; server room state, team, position, hold duration and running gate decide completion |
| Client map-object transforms, animation/control and vehicle-use records | Consumed without changing or forwarding world results |
| Legacy portal completion | No hosted human effect; no server portal-volume implementation yet |
| Client dropped-weapon transforms | Ignored; `ServerDrops` supplies the pickup location and expiry |
| Movement firing / aiming flags | Combat clocks supply the firing penalty; aiming is an intent allowed only for a ready eligible weapon |
| C4 equipment | Granted as a mission item to attackers; cannot fire a damaging ray |
| Game kill notification | Serialized per recipient; hidden enemy coordinates are redacted on this channel too |

Tests in `battleAntiCheat.test.ts` cover respawn spam, round resurrection, loading replays, ignored client deaths, environmental kill credit and Game-channel coordinate privacy. `combatAuthority.test.ts` covers mode ammunition, ballistic exhaustion and C4 fire rejection. `combatWorld.test.ts` covers raw result packets, penetration, sniper hits, timed melee, prop blast occlusion and server drop collision/expiry. `playerMovement.test.ts` proves clearing the client firing flag cannot remove the server firing penalty.

This audit covers gameplay currently implemented by the browser port. It does not add original-game features absent from the port. Interactive moving platforms/vehicles/doors, portal volumes and animated bone hitboxes still need server implementations and asset-backed verification before those features can be enabled. They must not regain client authority as a compatibility fallback. Local viewmodels, recoil animation, sound, particles and input prediction remain client presentation; their local hit results do not alter online match HP, inventory, scoring or collision.
