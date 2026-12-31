FROM node:22-alpine AS build
WORKDIR /app
# prisma generate loads prisma.config.ts. Never pass live credentials into the build.
ENV DATABASE_URL=postgresql://localhost:5432/build_only
COPY package*.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci
COPY tsconfig*.json nest-cli.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package*.json /app/prisma.config.ts ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/dist ./dist
# uploaded to the rigs by the background game-inventory fetch
COPY deploy/agent ./deploy/agent
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:4000/health || exit 1
# Schema changes run once in a separate, reviewed release step, never in API replicas.
CMD ["node", "dist/main.js"]
