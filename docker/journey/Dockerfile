# Journey runner for the verification plane: Node plus a headless Chromium driven by Playwright.
# Built once; the stack network is internal, so nothing can be installed at run time.
# Libraries are listed by hand instead of `--with-deps`, which pulls in several hundred MB of fonts and X tools.
FROM node:22-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /runner
RUN apt-get update && apt-get install -y --no-install-recommends \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 libdbus-1-3 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 \
      libpango-1.0-0 libcairo2 libx11-6 libxcb1 libxext6 libglib2.0-0 libexpat1 fonts-liberation \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --no-audit --no-fund playwright-core@1.65.1 pg@8.13.1 \
 && npx playwright-core install --only-shell chromium \
 && npm cache clean --force && rm -rf /root/.npm /tmp/*
USER node
CMD ["node", "/runner/journey.mjs", "/cases"]
