# The server: API, MCP, the embedded Studio and background jobs. The site files are served by the web container
# (web/Dockerfile); without WEB_SHELL_URL and a web/dist build the server answers the API only.
# Built from the repository root (docker-compose.yml): the workspace lock file lives there.
FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
# Runtime dependencies of the server only: the code runs through tsx without a compile step.
RUN npm ci --workspace server --omit=dev

FROM node:26-alpine AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
WORKDIR /app
RUN addgroup -S app && adduser -S -G app app \
 && mkdir -p /app/data /app/files && chown app:app /app/data /app/files
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY studio ./studio
# Дані схем студії й вкладення лежать у томі, поза образом: перестворення контейнера їх не губить.
ENV STUDIO_DATA_DIR=/app/data/studio
USER app
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health/ready" || exit 1
CMD ["node", "--import", "tsx", "server/src/index.ts"]
