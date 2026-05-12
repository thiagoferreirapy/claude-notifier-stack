FROM node:20-slim AS deps

WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=dev

FROM node:20-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps /app/server/node_modules ./server/node_modules
COPY server/ ./server/
COPY front/ ./front/

WORKDIR /app/server
EXPOSE 3000

CMD ["node", "server.js"]
