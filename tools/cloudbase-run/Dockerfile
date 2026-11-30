FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=9000

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY index.cjs ./
COPY dist/ dist/

USER node
EXPOSE 9000
CMD ["node", "index.cjs"]
