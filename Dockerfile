# Images for the local demo (see docker-compose.yml), not for production.

FROM node:24-alpine AS backend
WORKDIR /app
COPY package.json package-lock.json ./
# Development dependencies included: the server runs through tsx.
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY db ./db
COPY knowledge-base ./knowledge-base
COPY knowledge-sources ./knowledge-sources
USER node
EXPOSE 3000
# node itself is the main process, so it receives SIGTERM and shuts down gracefully.
CMD ["node", "--import", "tsx", "src/server/main.ts"]

FROM node:24-alpine AS frontend
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend ./
# The frontend imports the HTTP contract (types only) from the backend sources.
COPY src/contract /app/src/contract
COPY src/domain /app/src/domain
# Vite writes a temporary file there when it loads its configuration.
RUN npm run build && mkdir -p node_modules/.vite-temp && chown node node_modules/.vite-temp
USER node
EXPOSE 5173
# Serves the build and forwards /api to the backend.
CMD ["node", "node_modules/vite/bin/vite.js", "preview", "--host", "0.0.0.0", "--port", "5173", "--strictPort"]
