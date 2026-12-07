FROM node:22-slim AS deps
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY . .
EXPOSE 3000
# Metrics-only port: serves GET /metrics and nothing else (METRICS_PORT).
# Publish it so that only the monitoring server can reach it (security group).
EXPOSE 9464
# --require loads src/tracing.js BEFORE the app, so its instrumentation can patch
# http/express/pino as they load. Tracing is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
CMD ["node", "--require", "./src/tracing.js", "src/server.js"]