# Build stage
FROM node:20-alpine AS builder

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY web/package*.json ./web/

# Install dependencies
RUN npm ci --ignore-scripts=false
RUN cd web && npm ci

# Copy source code
COPY . .

# Build project
RUN npm run build

# Production stage
FROM node:20-alpine AS production

WORKDIR /app

# Install production dependencies only
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts=false && npm cache clean --force

# Copy built files from builder（web 构建产物输出到 dist/web，已包含在 dist 中）
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/bin ./bin
COPY --from=builder /app/config.example.yaml ./config.example.yaml

# Create data directory for SQLite / config / sessions
RUN mkdir -p /app/data

# Create non-root user
RUN addgroup -g 1001 -S hrids && \
    adduser -S hrids -u 1001 -G hrids

# Set ownership
RUN chown -R hrids:hrids /app

USER hrids

# 配置/会话/记忆/日志统一落在 /app/data（可通过卷持久化）
ENV HRIDS_CONFIG_DIR=/app/data

# Gateway 默认端口
EXPOSE 3282

# Health check：真实探活 /health，而不是空进程检查
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${GATEWAY_PORT:-3282}/health" >/dev/null 2>&1 || exit 1

# Default command
ENTRYPOINT ["node", "dist/cli/index.js"]
CMD ["--help"]
