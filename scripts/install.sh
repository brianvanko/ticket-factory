#!/bin/sh
# Installs the factory engine and the `factory` command, then runs `factory setup`.
#
#   curl -fsSL https://raw.githubusercontent.com/brianvanko/ticket-factory/main/scripts/install.sh | sh
#
# It needs Node 22 or later and git, and make and a C++ compiler when no prebuilt SQLite binary fits (Ubuntu: apt-get install build-essential python3). It never uses sudo and never writes outside the folders below.
# Run it again to update: it pulls the engine and refreshes the link. Add --dry-run to see each step without running it.
#
#   FACTORY_INSTALL_DIR  where the engine lives             (default: $HOME/.factory/engine)
#   FACTORY_BIN_DIR      where the `factory` link goes       (default: $HOME/.local/bin)
#   FACTORY_REPO_URL     the engine repository to clone      (default: https://github.com/brianvanko/ticket-factory.git)
#   FACTORY_REF          the branch or tag to install        (default: main)

set -eu

DRY=0
for arg in "$@"; do
	case "$arg" in
	--dry-run) DRY=1 ;;
	-h | --help)
		sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*)
		echo "unknown option: $arg (use --dry-run or --help)" >&2
		exit 2
		;;
	esac
done

HOME_DIR="${HOME:?HOME is not set}"
REPO_URL="${FACTORY_REPO_URL:-https://github.com/brianvanko/ticket-factory.git}"
REF="${FACTORY_REF:-main}"
DIR="${FACTORY_INSTALL_DIR:-$HOME_DIR/.factory/engine}"
BIN_DIR="${FACTORY_BIN_DIR:-$HOME_DIR/.local/bin}"

say() { printf '%s\n' "$*"; }
step() { say "==> $*"; }
die() {
	say "error: $*" >&2
	exit 1
}

# Runs a command, or only prints it with --dry-run.
doit() {
	if [ "$DRY" = 1 ]; then
		say "    would run: $*"
	else
		"$@"
	fi
}

if [ "$DRY" = 1 ]; then say "Dry run: nothing will be changed."; fi

step "Checking Node"
command -v node >/dev/null 2>&1 || die "Node is not installed. Install Node 22 or later from https://nodejs.org, then run this again."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] 2>/dev/null || die "Node $NODE_MAJOR is too old. Install Node 22 or later from https://nodejs.org, then run this again."
say "    Node $(node -v)"

step "Checking git"
command -v git >/dev/null 2>&1 || die "git is not installed. On a Mac run: xcode-select --install. On Ubuntu run: sudo apt-get install git"
say "    $(git --version)"

step "Checking pnpm"
# The command can exist and still not run: outside a project, a corepack shim picks the newest pnpm, and that download can be unusable.
PNPM_VERSION="$(pnpm --version 2>/dev/null || true)"
if [ -n "$PNPM_VERSION" ]; then
	say "    pnpm $PNPM_VERSION"
else
	command -v corepack >/dev/null 2>&1 || die "pnpm is not installed and corepack is not available. See https://pnpm.io/installation, then run this again."
	if command -v pnpm >/dev/null 2>&1; then
		say "    pnpm is there but does not run, so this sets pnpm 10 as the one to use."
	else
		say "    pnpm is missing, so this turns it on with corepack."
		doit corepack enable || die "corepack could not turn pnpm on. Run: npm install -g pnpm"
	fi
	doit corepack prepare pnpm@10 --activate
	if [ "$DRY" != 1 ]; then
		[ -n "$(pnpm --version 2>/dev/null || true)" ] || die "pnpm still does not run. Run: npm install -g pnpm@10, then run this again."
	fi
fi

step "Getting the engine in $DIR"
if [ -d "$DIR/.git" ]; then
	doit git -C "$DIR" pull --ff-only
elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
	die "$DIR exists and is not a factory checkout. Move it, or set FACTORY_INSTALL_DIR to another folder."
else
	doit mkdir -p "$(dirname "$DIR")"
	doit git clone --depth 1 --branch "$REF" "$REPO_URL" "$DIR"
fi

step "Installing the engine's packages"
if [ "$DRY" = 1 ]; then
	say "    would run: (cd $DIR && pnpm install --frozen-lockfile)"
else
	(cd "$DIR" && pnpm install --frozen-lockfile)
fi

step "Linking the factory command into $BIN_DIR"
doit mkdir -p "$BIN_DIR"
doit chmod +x "$DIR/bin/factory"
doit ln -sf "$DIR/bin/factory" "$BIN_DIR/factory"
case ":$PATH:" in
*":$BIN_DIR:"*) say "    $BIN_DIR is already on your PATH." ;;
*) say "    $BIN_DIR is not on your PATH. Add this line to your shell profile, then open a new terminal: export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

step "Running factory setup"
if [ "$DRY" = 1 ]; then
	say "    would run: $BIN_DIR/factory setup"
elif [ -t 1 ] && [ -r /dev/tty ]; then
	# When this script comes from a pipe, standard input is the script itself, so the questions read from the terminal.
	"$DIR/bin/factory" setup </dev/tty || say "factory setup reported a problem. Fix what it said, then run: factory setup"
else
	"$DIR/bin/factory" setup --non-interactive || say "factory setup reported a problem. Run it again from a terminal: factory setup"
fi

say ""
say "Done. Open a project folder and run: factory init"
