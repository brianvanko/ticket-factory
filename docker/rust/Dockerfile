# Toolchain image for Rust repos in the verification plane (L0 and L1 checks). Same contract as docker/verify.
# The tag is pinned to an exact release that exists on the registry (checked with `docker manifest inspect`); bump it on purpose.
# rustfmt and clippy are installed so a repo can use `cargo fmt --check` and `cargo clippy` as its level 0 command.
FROM rust:1.100.0-slim-bookworm
ENV CI=1 CARGO_HOME=/home/runner/.cargo CARGO_TERM_COLOR=never
RUN apt-get update && apt-get install -y --no-install-recommends git build-essential pkg-config libssl-dev \
 && rm -rf /var/lib/apt/lists/* \
 && rustup component add rustfmt clippy \
 && useradd --create-home --uid 1000 runner \
 && mkdir -p /work /pnpm-store /contract && chown runner:runner /work /pnpm-store /contract
USER runner
WORKDIR /work
CMD ["sleep", "infinity"]
