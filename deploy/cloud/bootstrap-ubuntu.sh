#!/usr/bin/env bash
# Sets up an Ubuntu 22.04 or 24.04 machine to run the factory. Read it first; it installs packages and creates a user.
# Run as root:  sudo bash bootstrap-ubuntu.sh <engine-git-url> <workspace-git-url>
# It does not start the service and it stores no credential. After it: put the credentials in Parameter Store (or a secrets
# folder), clone each repo the workspace names, run `factory doctor`, then enable the unit (see docs/cloud.md).
set -euo pipefail

ENGINE_URL="${1:?usage: bootstrap-ubuntu.sh <engine-git-url> <workspace-git-url>}"
WORKSPACE_URL="${2:?usage: bootstrap-ubuntu.sh <engine-git-url> <workspace-git-url>}"
NODE_VERSION="${NODE_VERSION:-24.11.0}"
ROOT=/opt/factory

if [ "$(id -u)" -ne 0 ]; then echo "run as root (sudo)" >&2; exit 1; fi
. /etc/os-release
case "$ID-$VERSION_ID" in ubuntu-22.04|ubuntu-24.04) ;; *) echo "tested for Ubuntu 22.04 and 24.04 only (this is $ID $VERSION_ID)" >&2; exit 1 ;; esac

apt-get update -y
# build-essential and python3: the SQLite module is compiled on this machine when no prebuilt binary fits its Node and CPU.
apt-get install -y --no-install-recommends ca-certificates curl git xz-utils zip unzip build-essential python3

# Docker engine from Docker's own repository.
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi

# Node 24 in its own folder, so the PATH in the unit can name it.
if [ ! -x /usr/local/node24/bin/node ]; then
  arch="$(dpkg --print-architecture)"; case "$arch" in amd64) narch=x64 ;; arm64) narch=arm64 ;; *) echo "unsupported $arch" >&2; exit 1 ;; esac
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${narch}.tar.xz" -o /tmp/node.tar.xz
  mkdir -p /usr/local/node24 && tar -xJf /tmp/node.tar.xz -C /usr/local/node24 --strip-components=1 && rm /tmp/node.tar.xz
fi
export PATH=/usr/local/node24/bin:$PATH
corepack enable
# sudo resets PATH, and a login shell does not read this script's PATH, so link the tools into a folder every PATH has. Without
# this, `sudo -u factory ... pnpm factory doctor` (docs/cloud.md) fails with "pnpm: No such file or directory". The systemd unit
# still names the Node folder itself.
for tool in node npm npx corepack pnpm; do ln -sf "/usr/local/node24/bin/$tool" "/usr/local/bin/$tool"; done

# The AWS CLI, only needed when credentials come from Parameter Store.
if ! command -v aws >/dev/null; then
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o /tmp/awscliv2.zip
  unzip -q /tmp/awscliv2.zip -d /tmp && /tmp/aws/install && rm -rf /tmp/aws /tmp/awscliv2.zip
fi

# A normal user, in the docker group, owning the engine, the workspace and the state.
id factory >/dev/null 2>&1 || useradd --system --create-home --home-dir /home/factory --shell /usr/sbin/nologin factory
usermod -aG docker factory
mkdir -p "$ROOT" /var/lib/factory
chown -R factory:factory "$ROOT" /var/lib/factory

as_factory() { sudo -u factory -H env PATH="$PATH" bash -lc "$1"; }
[ -d "$ROOT/engine" ] || as_factory "git clone '$ENGINE_URL' '$ROOT/engine'"
[ -d "$ROOT/workspace" ] || as_factory "git clone '$WORKSPACE_URL' '$ROOT/workspace'"
as_factory "cd '$ROOT/engine' && pnpm install --frozen-lockfile"

ln -sf "$ROOT/engine/bin/factory" /usr/local/bin/factory
install -m 0644 "$ROOT/engine/deploy/cloud/factory.service" /etc/systemd/system/factory.service
echo
echo "Done. The factory user has no login shell, so run its commands with: sudo -u factory -H bash -c '...'. Next, in this order:"
echo "  1. clone every repo that $ROOT/workspace/service-map.yaml names, at the paths it gives (as the factory user)"
echo "  2. put the credentials in Parameter Store under the path in the unit, or in files (see docs/cloud.md)"
echo "  3. sudo -u factory -H env FACTORY_HOME=/var/lib/factory FACTORY_WORKSPACE=$ROOT/workspace factory doctor"
echo "  4. edit /etc/systemd/system/factory.service, then: systemctl daemon-reload && systemctl enable --now factory"
