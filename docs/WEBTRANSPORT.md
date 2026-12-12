# WebTransport migration

The client can try WebTransport for match traffic and fall back to the existing WebSocket match transport. Login, lobby, inventory and room coordination keep their current connections.

The client and HTTP/3 match listener are deployed in production as `webtransport-20261123-v1`. Supported browsers try WebTransport automatically; unsupported browsers and unavailable UDP routes fall back to WebSockets.

## Client selection

`src/net/connectMatch.ts` is used by both initial match connection and reconnection. An unset `VITE_MATCH_WEBTRANSPORT_URL` preserves the existing WebSocket path without an extra connection attempt. When an HTTPS endpoint is configured and the browser exposes WebTransport, the client tries it first. The 1.5-second connection budget covers session establishment, stream creation and ticket authentication. The budget is adjustable through connector options for tests and tuning.

Missing API support, construction errors, failed authentication, unavailable datagrams and connection timeout close the failed attempt and use WebSockets. Cancellation closes the attempt without opening a fallback. The client does not race two authenticated gameplay connections or replay events after an established connection fails. Established failures go through PB's existing match reconnect path; reconnect uses the same selector.

WebTransport sessions reporting `reliable-only` are rejected for this path. The adapter must have datagrams. Packets larger than the negotiated datagram size use the reliable stream; replaceable state does not build a stream backlog. Reliable stream writes are bounded. Oversized/malformed messages close the connection.

## PB match protocol v2

The configured endpoint receives `room=<room-key>&slot=<slot>` query parameters. The battle ticket is sent inside the encrypted reliable stream, never in the URL.

The client opens one bidirectional stream. Each stream frame contains a four-byte unsigned big-endian length, a one-byte kind, and the payload. The length includes the kind byte. Kind 0 contains UTF-8 JSON control data; kind 1 contains a four-byte unsigned big-endian connection sequence followed by the unchanged PB match packet (at most 8,192 bytes). The decoder handles arbitrary stream chunk boundaries and rejects truncated frames, invalid sizes and unknown kinds.

The first client control frame is `{ "t": "auth", "ticket": "…", "protocol": "pb-match-v2" }`. The server must verify the same ticket, room, player and slot membership as `/match`, then return `{ "t": "ready" }`. Only then does the client send REGISTER and gameplay. A server closure uses `{ "t": "close", "code": 4004, "reason": "NOT_IN_MATCH" }` with the existing match close-code semantics.

Reliable events use kind-1 stream frames. Replaceable state uses WebTransport datagrams with the same sequence envelope. Stale or duplicate datagrams are discarded. Older reliable packets retain their events but their position updates are removed, so delayed events do not roll positions back. The datagram size limit comes from `session.datagrams.maxDatagramSize`; it is not assumed to match the existing 8 KiB PB packet limit. The server must apply the same framing, size limits, ticket admission, rate limits, slot-spoofing checks, single-link replacement and cleanup rules as the current WebSocket endpoint.

## Server and hosting

`server/src/match/webTransportServer.ts` runs HTTP/3 in the authoritative match process. Both transports share ticket verification, membership checks, peer replacement, rate limits and cleanup through `admitMatchPeer`. The core reliability flag selects streams for one-shot events and datagrams for replaceable state. Repeated held-weapon snapshots remain replaceable.

Set `PB_WEBTRANSPORT_PORT`, `PB_WEBTRANSPORT_CERT`, `PB_WEBTRANSPORT_KEY` and an explicit `PB_WEB_ORIGINS` allowlist. The listener accepts `/match-wt`, limits connections and authentication time, bounds reliable queues and reloads renewed certificate files. Setting only the client endpoint does not create an HTTP/3 listener.

The production endpoint is `https://pb-wt.bevsoft.com/match-wt`, with a dedicated UDP/443 load balancer forwarding to UDP/8443 in the existing PB process. It requires a trusted certificate, DNS record and narrowly scoped firewall rules. The existing shared HTTP ingress and TURN service stay separate. The user explicitly approved the narrow public/private firewall scope before activation.

Before rollout, build from the exact deployed image with only the migration source changes. The upstream Linux ARM64 prebuilt requires GLIBC_2.38, newer than the existing image; compile the native module against the existing base and verify it loads. This packaging check now passes: the native module is compiled with Clang 19 and the ARM64 listener starts in the non-root, read-only production container. The isolated image was published and deployed through Skaffold. The public trusted-certificate endpoint passed a two-player authenticated match check, including datagram state, reliable events and unavailable-UDP WebSocket fallback. Phone network changes, suspend/resume and real-device coverage remain outstanding.

## Browser compatibility

Current Chromium and Firefox browsers on desktop and Android support WebTransport. WebKit added support in Safari 26.4, including iOS. Older Apple OS/browser versions and embedded browsers can lack it; a different browser brand on an older iPhone does not establish support. Feature detection and an authenticated connection attempt determine the route, without asking the player.

A supported browser can still fail to connect on a network that blocks UDP or through some proxies/VPNs. Fallback is therefore required independently of browser version. Real-device testing remains outstanding; unit tests cannot establish phone compatibility.

Sources checked on 23 November 2026:

- [WebKit: Safari 26.4 features](https://webkit.org/blog/17862/webkit-features-for-safari-26-4/)
- [Chrome: WebTransport API and browser support](https://developer.chrome.com/docs/capabilities/web-apis/webtransport)
- [W3C WebTransport specification](https://www.w3.org/TR/webtransport/)

## Verification

Run `node --experimental-transform-types --test src/net/test/webTransportMatch.test.ts` for framing, auth, channel selection, cancellation and fallback tests. These use real Web Streams with an in-memory endpoint fixture; they are not QUIC interoperability tests.

Run the existing `src/net/test/serverMatch.test.ts` suite to verify that the default WebSocket path still performs authenticated match registration, replication and server-authoritative combat. Run server typechecking and `npm run build:prod` before integration.

Local Chromium interoperability passed against the native HTTP/3 server: two authenticated players registered, received datagram state and reliable events, then an unreachable UDP endpoint fell back to an authenticated WebSocket match. Evidence and the rerunnable browser check are in `../review/webtransport-migration/` from the project workspace root. The combined transport/core suite passed 26 tests. The production check also passes; real phone compatibility remains unverified.
