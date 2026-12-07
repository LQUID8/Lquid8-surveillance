FROM node:20-alpine

# Install FFmpeg (for RTSP/ONVIF/HTTP/HLS streaming, recording, snapshots, motion detection) and timezone data
RUN apk add --no-cache ffmpeg tzdata ca-certificates

WORKDIR /app

# Install production dependencies
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

# Copy application source
COPY server ./server
COPY public ./public

# Create default persistent directories
RUN mkdir -p /config /recordings /tmp/lquid8-streams

ENV NODE_ENV=production \
    PORT=8080 \
    CONFIG_DIR=/config \
    RECORDINGS_DIR=/recordings \
    STREAMS_DIR=/tmp/lquid8-streams \
    TZ=UTC

EXPOSE 8080

VOLUME ["/config", "/recordings"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

CMD ["node", "server/index.js"]
