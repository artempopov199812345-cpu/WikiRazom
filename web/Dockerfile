# The site: the SPA built by Vite and served by nginx, which passes the API, MCP, Studio and pages to the server
# (web/nginx/templates/default.conf.template). Built from the repository root (docker-compose.yml): the build reads the
# workspace lock file, the server's types and Studio's texts.
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run build -w web

FROM nginx:stable-alpine AS runtime
# WIKI_SERVER_URL: where nginx passes everything that is not a site file. NGINX_ENTRYPOINT_LOCAL_RESOLVERS: the image
# writes the container's DNS server into NGINX_LOCAL_RESOLVERS, so the server's name is resolved per request.
ENV WIKI_SERVER_URL=http://server:3000 \
    NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
COPY web/nginx/templates/ /etc/nginx/templates/
COPY web/nginx/wikirazom/ /etc/nginx/wikirazom/
COPY --chmod=755 web/nginx/entrypoint/ /docker-entrypoint.d/
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:8080/healthz" || exit 1
