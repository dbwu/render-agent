FROM node:22.23.5-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22.23.5-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY schemas ./schemas
RUN mkdir /app/.data && chown node:node /app/.data
USER node
ENV HOST=0.0.0.0
EXPOSE 8080
CMD ["node","dist/index.js"]
