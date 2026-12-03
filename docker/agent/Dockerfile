# Image for every agent run: Claude Code, git, and the toolchains the repos need.
# No credentials are baked in and none are passed at run time.
FROM node:22-bookworm-slim
RUN npm install -g pnpm@10.11.0 && npm cache clean --force
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep python3 python3-pip python3-venv \
 && rm -rf /var/lib/apt/lists/*
# python3 lets the coder run a Python repo's tests itself (the plane's own run in docker/python is the one that counts).
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_BREAK_SYSTEM_PACKAGES=1 PYTHONDONTWRITEBYTECODE=1
# Pin Claude Code. Re-run the backtest set whenever this changes.
ARG CLAUDE_CODE_VERSION=2.1.329
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force
ENV CI=1 \
    HOME=/home/agent \
    npm_config_update_notifier=false \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
# The root filesystem is mounted read-only at run time; /home/agent and /tmp are tmpfs.
RUN ln -sf /usr/bin/python3 /usr/local/bin/python && mkdir -p /workspace /home/agent && chmod 1777 /workspace /home/agent
WORKDIR /workspace
