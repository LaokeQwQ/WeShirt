FROM node:22-bookworm-slim AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY vite.config.js ./
COPY frontend/ frontend/
COPY public/ public/
COPY packages/ packages/
COPY cloudbase/downloads/ downloads/
RUN npm run build \
    && mkdir -p dist/download \
    && cp downloads/index.html downloads/style.css downloads/icon.svg downloads/release.js dist/download/ \
    && sed -i 's|src="./release.js"|src="./release.js" data-release-base="/updates/android/"|' dist/download/index.html

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=9000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=frontend /app/dist dist/
COPY packages/ packages/
COPY server/ server/
COPY tools/cloudbase-run/service.mjs tools/cloudbase-run/storage.mjs tools/cloudbase-run/
COPY tools/cloudbase-fn/weshirt-api-preview/handler.mjs tools/cloudbase-fn/weshirt-api-preview/
COPY tools/cloudbase-fn/weshirt-channel-gateway/index.mjs tools/cloudbase-fn/weshirt-channel-gateway/
COPY tools/vps/*.mjs tools/vps/
USER node
EXPOSE 9000
CMD ["node", "tools/vps/index.mjs"]
