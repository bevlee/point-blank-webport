# Single-browser rendered match on Griffin

Run `./run.sh` to build the QA client without connecting. Use `./run.sh --production` only for an authorized live match. It creates 16 production guest accounts and one private room, then runs an 8v8 match at 640×360 per page. Guest cookies live in memory. The test closes the pages and removes the scratch directory on exit. Server-side guest records can remain.

The default source is the repository containing this script. Set PB_GAME_ROOT to a clean checkout with dependencies and public/assets to reproduce a particular revision. The runner compiles that local client and serves local assets through Playwright. Production provides authentication, rooms and combat. This does not test CDN download performance or interactive controls.

On Griffin, run `npm ci` here if dependencies are missing. PB_CHROMIUM can override the path to the full Chromium binary. This configuration requires hardware Vulkan on the Radeon GPU. The runner rejects software fallback. GPU sampling reads the Griffin card1 sysfs counter. It runs independently of the game backend and needs no cluster credentials.

## Startup and verification

One browser hosts 16 isolated contexts. The runner prepares the level, signs in and negotiates WebTransport. Each batch of four clients warms shaders and renders the initial scene. Already initialized pages hold continuous draws until the last batch is ready. The runner releases all pages together and waits for two frames from each before spawning. There is no draw suppression during combat.

Every four players share one network profile. Added round-trip delay is 0, 60, 150 or 250 ms. Per-direction jitter is ±0, 5, 15 or 30 ms and random packet loss is 0, 0.5, 2 or 3 percent. The relays affect match traffic after initialization. The room connection stays unshaped.

Each run has a separate results directory. Inspect live7.log for the last shader, draw and readiness events per client. A stalled evaluation times out with the client index. An unchanged frame counter for over five seconds fails the match on the next sample. The entire process has a separate deadline. An error ends the test without retrying the match automatically.

The summary checks WebTransport, frame progress, WebGL context loss, scores, kill delivery and backend health. Frame rates and slow-frame counts use the common active sample window. Startup time runs from the first graphics call to the last client confirming two frames. Max frame gap includes the period before the common sample window. Scripted movement, screenshots and other workloads on Griffin can affect timings.

## One rendered player

Run `PB_RENDER_COUNT=1 ./run.sh --production` for one rendered client and 15 network-only clients. The first guest uses the unshaped network profile and renders at 640×360. Other guests skip level preparation and WebGL startup. All 16 authenticate, join, move, shoot and respawn through the same scripted controls. The summary checks the rendered HUD, all room scores and all kill callbacks. It also reports frame time percentiles for the common active window in milliseconds. Screenshots are taken from the rendered client. The default remains 16 rendered clients.

### Fixed resolution runs

Use `PB_RENDER_COUNT=1 PB_HEIGHT=1080 ./run.sh --production` for 1920×1080 or set `PB_HEIGHT=1440` for 2560×1440. These modes set the rendered page to device scale 1, native rendering and dynamic resolution off. The summary rejects a run if any measured scene draw uses the wrong buffer dimensions. Network-only pages remain at 640×360. Omitting PB_HEIGHT keeps the original 360p settings.
