# OpsDesk image: one image, several roles.
#   docker build -t opsdesk .
#   docker run ... opsdesk                          -> API (npm start)
#   docker run ... opsdesk npm run worker           -> worker
#   docker run ... opsdesk npm run db:migrate       -> apply migrations (non-destructive)
#   docker run ... opsdesk node src/start-render.ts -> migrations, then API + worker in one container
#                                                      (single free instance, e.g. Render free plan)

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
# prisma.config.ts needs a syntactically valid URL to generate the client; nothing connects at build time.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npm run build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
WORKDIR /app
RUN addgroup -S opsdesk && adduser -S opsdesk -G opsdesk
COPY --from=build --chown=opsdesk:opsdesk /app/node_modules ./node_modules
COPY --from=build --chown=opsdesk:opsdesk /app/package.json /app/package-lock.json /app/tsconfig.json /app/prisma.config.ts ./
COPY --from=build --chown=opsdesk:opsdesk /app/prisma ./prisma
COPY --from=build --chown=opsdesk:opsdesk /app/src ./src
COPY --from=build --chown=opsdesk:opsdesk /app/frontend/dist ./frontend/dist
USER opsdesk
EXPOSE 4000
# Shell form so ${PORT} is expanded at run time (platforms such as Render set PORT, e.g. 10000).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD wget -qO- "http://127.0.0.1:${PORT:-4000}/health" >/dev/null || exit 1
CMD ["npm", "start"]
