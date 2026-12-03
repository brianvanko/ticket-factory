# Toolchain image for Python repos in the verification plane (L0 and L1 checks). Same contract as docker/verify:
# a /work directory the unprivileged user owns, and a container that sleeps until commands are exec'd into it.
# Built and run by `factory selftest` (python-* scenarios) and `factory onboard --check`.
FROM python:3.12-slim-bookworm
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1 PYTHONDONTWRITEBYTECODE=1 CI=1
# Build tools for wheels that compile (psycopg2, lxml); removed packages lists keep the layer small.
RUN apt-get update && apt-get install -y --no-install-recommends build-essential libpq-dev libxml2-dev libxslt1-dev git \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 runner \
 && mkdir -p /work /pnpm-store /contract && chown runner:runner /work /pnpm-store /contract
USER runner
WORKDIR /work
ENV PATH="/home/runner/.local/bin:${PATH}"
CMD ["sleep", "infinity"]
