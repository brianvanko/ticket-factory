# Toolchain image for the verification plane's repo checks (L0-L2).
FROM node:22-bookworm-slim
RUN npm install -g pnpm@10.11.0 && npm cache clean --force
ENV CI=1 npm_config_store_dir=/pnpm-store npm_config_update_notifier=false
RUN mkdir -p /work /pnpm-store /contract && chown node:node /work /pnpm-store /contract
USER node
WORKDIR /work
CMD ["sleep", "infinity"]
