FROM node:24-bookworm

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git procps python3 socat tmux \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
        arm64) checksum=8a2b5a305c55cc47bdc6dd50428169326072a28f0b69135b64e31ae89c9aef36 ;; \
        amd64) checksum=9a4310c768bf2986e29dfaec6cd97f84622f9c4138f5a5f836afba1f0fd95a72 ;; \
        *) exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://github.com/cli/cli/releases/download/v2.74.2/gh_2.74.2_linux_${arch}.deb" -o /tmp/gh.deb; \
    echo "$checksum  /tmp/gh.deb" | sha256sum -c -; \
    dpkg -i /tmp/gh.deb; \
    rm /tmp/gh.deb

RUN npm install --global --no-audit --no-fund pnpm@11.7.0 @deepseek-ai/dsh@0.2.1-rc.3 \
    && npm cache clean --force

WORKDIR /opt/superagent
COPY upstream/package.json upstream/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY upstream/ ./
RUN pnpm build \
    && install -d -o node -g node .artifacts

ENV HOME=/home/node
USER node
ENTRYPOINT []
CMD ["sleep", "infinity"]
