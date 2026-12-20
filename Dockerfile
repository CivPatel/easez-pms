# EASEZ TECH — EasezPMS Production Container (Node 22 Alpine, zero external deps)
FROM node:22-alpine AS runner

ENV NODE_ENV=production
ENV PORT=3000

WORKDIR /app

# Create non-root runtime user
RUN addgroup -S easez && adduser -S easez -G easez

COPY package.json tsconfig.json ./
COPY src ./src
COPY public ./public
COPY db ./db

USER easez

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health/live || exit 1

CMD ["node", "--experimental-strip-types", "src/server/index.ts"]
