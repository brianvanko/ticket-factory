# Toolchain image for Go repos in the verification plane (L0 and L1 checks). Same contract as docker/verify:
# a /work directory the unprivileged user owns, and a container that sleeps until commands are exec'd into it.
FROM golang:1.23-bookworm
ENV CI=1 GOFLAGS=-buildvcs=false GOPATH=/home/runner/go GOCACHE=/home/runner/.cache/go-build GOTOOLCHAIN=local
RUN apt-get update && apt-get install -y --no-install-recommends git build-essential \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 runner \
 && mkdir -p /work /pnpm-store /contract && chown runner:runner /work /pnpm-store /contract
USER runner
WORKDIR /work
CMD ["sleep", "infinity"]
