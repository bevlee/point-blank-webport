# Only static browser files leave this stage. Run Node and Vite natively on cross-builds.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
# Typechecking and bundling need neither FFmpeg nor the native WebTransport binary.
RUN npm ci --ignore-scripts
COPY server/package.json server/package-lock.json ./server/
RUN npm --prefix server ci --ignore-scripts
# Client smoke tests import server modules during typechecking.
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY server/src ./server/src
COPY admin ./admin
COPY public ./public
FROM dependencies AS frontend-build
ARG VITE_ASSET_CDN="https://assets.bevsoft.com"
ARG VITE_MATCH_WEBTRANSPORT_URL=""
RUN VITE_MATCH_WEBTRANSPORT_URL="$VITE_MATCH_WEBTRANSPORT_URL" npm run build:prod

# Build against the runtime libc; upstream ARM64 prebuilds target a newer glibc.
FROM node:22-bookworm-slim AS webtransport-native
RUN apt-get update && apt-get install -y --no-install-recommends cmake g++ clang-19 git python3 libicu-dev ninja-build
WORKDIR /native
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev
ENV CMAKE_BUILD_PARALLEL_LEVEL=2 CC=clang-19 CXX=clang++-19
RUN cd node_modules/@fails-components/webtransport-transport-http3-quiche \
    && node build.js extract-thirdparty \
    && ../../.bin/cmake-js rebuild -O build_linux_arm64 --CDnapi_build_version=6 --parallel 2

# Reuse only the missing static assets from the verified production image.
# Keep this digest available until the mounted asset archive includes them.
FROM docker.io/bevdev1/pb@sha256:3e06b6e875874e5eb5953f7bcf3c4182620520a7bfa50541e574ea72cce4c402 AS asset-repair

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libicu72 && rm -rf /var/lib/apt/lists/*
COPY deploy/install-nginx-debian.sh /tmp/install-nginx-debian.sh
RUN sh /tmp/install-nginx-debian.sh && rm /tmp/install-nginx-debian.sh
ENV NODE_ENV=production PB_NO_TCP=1 PB_WEB_HOST=0.0.0.0 PB_WEB_PORT=8090
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server/package.json server/package-lock.json ./server/
RUN npm --prefix server ci --omit=dev
COPY --from=webtransport-native /native/node_modules/@fails-components/webtransport-transport-http3-quiche/build_linux_arm64/Release/webtransport.node /app/server/node_modules/@fails-components/webtransport-transport-http3-quiche/build/Release/webtransport.node
COPY src ./src
COPY server/src ./server/src
COPY server/runtime ./server/runtime
COPY --from=frontend-build /app/dist ./dist
COPY --from=asset-repair /app/dist/assets/ ./dist/assets/
COPY --from=asset-repair /app/dist/hit-fx/ ./dist/hit-fx/
COPY deploy/kubernetes-nginx.conf ./deploy/kubernetes-nginx.conf
COPY deploy/bootstrap-assets.mjs ./deploy/bootstrap-assets.mjs
USER node
EXPOSE 8080 8090
CMD ["node", "server/src/main.ts"]
