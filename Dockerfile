FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    HEADLESS=1 \
    HOST=0.0.0.0 \
    PORT=4173 \
    PATH="/root/.bun/bin:/usr/local/bin:${PATH}"

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    unzip \
    git \
    ffmpeg \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install Bun runtime
RUN curl -fsSL https://bun.sh/install | bash

# Install cloudflared matching amd64 or arm64 architecture
RUN ARCH="$(dpkg --print-architecture)" \
    && curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}" -o /usr/local/bin/cloudflared \
    && chmod +x /usr/local/bin/cloudflared

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# Install Chromium + Playwright OS shared libraries
RUN bunx playwright install chromium --with-deps

COPY . .

EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4173/api/health || exit 1

CMD ["bun", "run", "src/server.ts"]
