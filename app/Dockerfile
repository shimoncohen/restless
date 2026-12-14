FROM node:24.22.2-bookworm-slim AS build

WORKDIR /build
COPY app/backend/package*.json app/backend/
COPY app/frontend/package*.json app/frontend/
RUN npm ci --prefix app/backend && npm ci --prefix app/frontend
COPY app/backend app/backend
COPY app/frontend app/frontend
# The frontend imports the backend's generated API types, so the backend builds first.
RUN npm run build --prefix app/backend && npm run build --prefix app/frontend

FROM node:24.22.2-alpine AS runtime

RUN apk add --no-cache dumb-init
ENV NODE_ENV=production
ENV RESTLESS_UI_DIR=/app/ui

WORKDIR /app/backend
COPY app/backend/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /build/app/backend/dist dist
COPY app/backend/config config
COPY --from=build /build/app/frontend/dist /app/ui
# The client generated in the build stage carries the glibc query engine; this one carries the musl engine.
RUN npx prisma generate --schema dist/db/prisma/schema.prisma

# Files stay root:0 and group-readable, which OpenShift's arbitrary UID in group 0 needs; nothing here is written at runtime.
USER 1000
EXPOSE 8080
WORKDIR /app/backend/dist
CMD ["dumb-init", "node", "--import", "./instrumentation.mjs", "./index.js"]
