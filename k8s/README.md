# PB on Bev Deploy

Production URL: https://pb.bevsoft.com. Namespace: `pb`. Context: `context-cszouotwbgq` (Sydney OKE, ARM64).

This follows the [Bev Deploy skill](/Users/bevan/.claude/skills/bev-deploy/SKILL.md): Skaffold builds/pushes Docker Hub images, Kustomize declares the namespace and workloads, Traefik routes HTTPS and cert-manager renews the single-host certificate. The application frontend and backend use the same `docker.io/bevdev1/pb` image in two containers. Both containers run non-root, with read-only roots and all capabilities dropped.

## Data and ownership

- Shared PostgreSQL: `postgres-client.db.svc.cluster.local:5432`; database `pb`, owner `pb_user`; namespace-local Secret `pb-db`, key `url`. The database was initialized from `db/init/001_init.sql` under its dedicated owner. The seed contains no user accounts; two private smoke-test accounts were subsequently created. Create your own game account on the site.
- Converted assets: a private `pb-assets` Standard Object Storage bucket in Sydney stores a SHA-256-pinned archive. The `fetch-assets` init container downloads it into a 3Gi temporary `emptyDir`; frontend and backend mount its `files` subdirectory read-only. No asset PVC is required. The scoped, read-only archive URL is in Secret `pb-object-assets`, key `url`; keep it out of Git and logs. Original assets remain excluded from images.
- Match simulation runs on the backend over the `/match` WebSocket. The server simulates AI seats, player movement, combat, props and dropped weapons. One application replica with `Recreate` is required: rooms and matches are in process memory. Deploy between games; restarts interrupt sessions.
- The existing database backup CronJob dumps the PostgreSQL cluster, including newly created databases. A separate first-deploy PB dump is retained outside Git. Never delete the database, archive object or asset-access Secret as a routine rollout step.

## Public asset CDN

CloudFront distribution `EA9R3M68IH531` serves `https://assets.bevsoft.com/assets/` on the Free plan. The HTTPS origin is `origin-assets.bevsoft.com`, which must continue resolving directly to Traefik. Keep the ACM DNS validation CNAME for certificate renewal. The distribution and Route 53 aliases are managed separately from Kustomize.

The asset route in `assets.yaml` exposes only static paths. Its CORS response is fixed to the game origin because cached GETs share a cache key across request origins. Preserve the original one-hour cache lifetime for unversioned objects. The Docker build sets `VITE_ASSET_CDN=https://assets.bevsoft.com` to mirror original paths. Pass an empty build argument to revert to same-origin assets. Leave `VITE_ASSET_BASE` unset unless publishing a hashed manifest, which takes precedence.

To verify a warm cache, fetch `/assets/maps/index.json` twice on the CDN hostname and check for `X-Cache: Hit from cloudfront` and the game origin in `Access-Control-Allow-Origin`. Compare bytes with the same path on `pb.bevsoft.com`. To bypass CloudFront, remove only the A and AAAA aliases for `assets.bevsoft.com` targeting `dm8xrk7kl6gwl.cloudfront.net` after confirming the wildcard DNS and Traefik route still work. Keep the origin and ACM records intact.

## Release

Use the Bev Deploy application profile for routine PB updates. It builds/pushes `docker.io/bevdev1/pb` and deploys only the PB application Deployment. Storage, ingress and certificates are unchanged. Use the full default configuration below for infrastructure updates.

```sh
skaffold build -p app-release --file-output=/tmp/pb-build.json
skaffold deploy -p app-release --build-artifacts=/tmp/pb-build.json
kubectl -n pb rollout status deployment/pb --timeout=5m
node deploy/check.mjs https://pb.bevsoft.com
```

Normal releases retain the Bev Deploy Git tag policy. For a reviewed isolated snapshot without `.git`, supply a unique `--tag` to `skaffold build`; record the source commit and included file hashes alongside its build-artifacts JSON. Do not build an unrelated dirty working tree or push release tags to the upstream author's repository.

```sh
kubectl config current-context
kubectl kustomize k8s >/dev/null
skaffold diagnose
skaffold build --file-output=/tmp/pb-build.json
skaffold deploy --build-artifacts=/tmp/pb-build.json
kubectl -n pb rollout status deployment/pb --timeout=5m
node deploy/check.mjs https://pb.bevsoft.com
```

Skaffold uses Git tag descriptions and resolves images to immutable digests. The first deployment is from the current modified working tree, recorded in `/Users/bevan/projects/pb/review/kubernetes-build-artifacts-final.json`. Do not run the generic release script against the upstream author's origin: it is not Bevan's fork. Set up an owned repository before publishing release tags.

Rollback the application between matches with `kubectl -n pb rollout undo deployment/pb`, or deploy a saved known-good build-artifacts file. Application schema updates must remain compatible with the rollback image.

## Network

Browsers connect to the application over HTTPS and WebSockets on port 443. The `/tcp` route carries account/lobby sessions and `/match` carries gameplay. PostgreSQL and backend port 8090 remain internal to the cluster.

## Verify and operate

```sh
kubectl -n pb get pods,svc,pvc,certificate
kubectl -n pb logs deployment/pb -c backend --tail=100
node deploy/check.mjs https://pb.bevsoft.com
```

The automated HTTP checker verifies real map bytes, production bundles, database readiness, WebSocket upgrades and origin rejection. It does not prove gameplay. Test two accounts from different networks in the same NStation Death Match room: movement, firing, damage, kills, respawns, leaving and a rematch.

Local development (8000) and the isolated Docker preview (18800) remain separate from the production database. Public hostname and registration are reachable without a site invitation gate. Set room passwords for friends matches.

## Object Storage asset bootstrap

Each new pod fetches the archive once, streams extraction without retaining a
compressed copy, validates SHA-256 and required map/weapon files, then starts
the app. Failed downloads or checksums fail closed and retries clear partial
files. The browser continues using same-origin `/assets/` and its existing
cache headers. Warm asset requests do not call Object Storage.

The private archive URL expires on 2036-11-24. Replace the scoped read-only
access request and update `pb-object-assets` before then, or when revoking it.
For new asset releases, upload a new immutable archive, update the URL Secret
and `PB_ASSETS_ARCHIVE_SHA256` together, and roll out between matches.

The storage-only 2026-11-24 release uses the previously deployed image as its
base to avoid shipping unrelated dirty game changes. Its Skaffold build and
manifest bundle is in the parent project's `review/object-storage-cutover/`.
Normal source builds copy the bootstrap script through the main Dockerfile.


## Authority release (2026-11-24)

`authority-20261124-v1` deploys image digest `sha256:99df128271ffe728208db992fb16f9402ba62e380c0a62d76eb2ee687445d262`. It is an isolated overlay on the previous live image, preserving the deployed login signer, native WebTransport runtime and live Deployment configuration. The unrelated workspace UI/social edits were excluded. The source hashes, exact patch, build artifacts, prior Deployment, rendered Deployment and checks are retained under `.audit/deploy/authority-20261124/`.

The private asset archive now includes the required NStation prop metadata and billboard models/textures. Its pinned SHA-256 is `da5aa2a72be528d8f17b13579d847aa78016ccb233ee3fbc0f77a9677a73a3f3`; scoped read access is in Secret `pb-authority-assets-20261124`. The original `pb-object-assets` Secret and archive remain available for rollback. No database migration was required.

The exact image/archive pair passed a temporary Kubernetes runtime preflight. HTTP/readiness/origin checks and authenticated production WebTransport movement, ammo, prop-state and server-bot checks passed. The temporary verification pod, QA room and QA account were removed. Future application rollouts must preserve the current live WebTransport environment and mounts as well as this asset pin; compare the rendered Deployment against the live one before applying it.

### Production WebTransport prerequisites

Both Skaffold builds target `https://pb-wt.bevsoft.com/match-wt`. The existing
`pb-webtransport` UDP load balancer selects `app=pb` and forwards UDP 443 to
8443 with local external traffic policy. Its OCI network annotations and DNS
are managed outside the application rollout. Keep that service in place.
The existing `pb-webtransport` Certificate in namespace `pb` uses the
`pb-webtransport` ClusterIssuer for `pb-wt.bevsoft.com`. Confirm that the
certificate is Ready and `pb-webtransport-tls` exists before deploying.
The backend mounts that secret read-only and requires it at startup.
