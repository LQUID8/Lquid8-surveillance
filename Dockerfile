FROM node:20-alpine

# Install FFmpeg, timezone data, and curl for optional go2rtc WebRTC/two-way audio binary
RUN apk add --no-cache ffmpeg tzdata ca-certificates curl

# Install go2rtc static binary (auto-detects amd64/arm64) for <0.3s WebRTC & Two-Way Audio
RUN ARCH=$(uname -m) && \
    if [ "$ARCH" = "x86_64" ]; then GO2RTC_ARCH="amd64"; \
    elif [ "$ARCH" = "aarch64" ]; then GO2RTC_ARCH="arm64"; \
    else GO2RTC_ARCH="arm"; fi && \
    (curl -fsSL "https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_${GO2RTC_ARCH}" -o /usr/local/bin/go2rtc && chmod +x /usr/local/bin/go2rtc) || true

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY server ./server
COPY public ./public

RUN mkdir -p /config /recordings /tmp/lquid8-streams

ENV NODE_ENV=production \
    PORT=8080 \
    CONFIG_DIR=/config \
    RECORDINGS_DIR=/recordings \
    STREAMS_DIR=/tmp/lquid8-streams \
    TZ=UTC

EXPOSE 8080 8555/tcp 8555/udp

VOLUME ["/config", "/recordings"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

CMD ["node", "server/index.js"]
