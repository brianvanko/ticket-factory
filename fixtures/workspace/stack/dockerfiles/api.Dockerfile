# Builds the API service for the integration stack. Lives in the factory repo,
# not the service repo, so a patch cannot change how the stack is built.
FROM node:22-bookworm-slim AS build
RUN npm install -g pnpm@10.11.0
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm prune --prod

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/package.json ./
USER node
EXPOSE 3001
CMD ["node", "dist/main.js"]
