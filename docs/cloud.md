# Running the factory in the cloud

The factory is not tied to a Mac. The engine is a Node program that starts Docker containers, so it runs on any Linux machine
with Docker. This page is the way to run it on one cloud VM (AWS is the worked example; nothing in the engine is AWS-only).

What has been shown, and what has not, as of 2026-12-02:

- **Shown:** the whole unit-test suite, the type check and the lint pass inside a Linux container (Node 24, Debian), once the `zip` program is installed. It was missing from the slim image, and without it the review bundle has no zip (the doctor now says so). The secret sources
  (mounted files and AWS Parameter Store) and the doctor checks are unit-tested against fakes.
- **Shown in a dry run on a clean Ubuntu 24.04 container, arm64, with no Docker daemon:** the bootstrap script, the one-line installer as an
  ordinary user, `factory setup`, `factory doctor`, one pass of `factory serve` and `factory health`, secrets read from a folder of
  files, and both systemd units checked with `systemd-analyze verify`. The dry run found ten gaps, all fixed. See "First boot on a new server".
- **Not shown:** a full ticket on a cloud VM, Docker running on the machine, `factory serve` started by systemd itself, a real
  Parameter Store lookup, the model proxy, and the GitHub runner. The unit text is verified and the service runs by hand.
  Try one small ticket by hand on the VM before trusting it with more.

## What it needs

| Need | Why |
|---|---|
| A Linux VM, 4 vCPU and 16 GB or more, 60 GB disk, Ubuntu 22.04 or 24.04 (the bootstrap script) or any Linux with Docker | Agents and stacks run as sibling Docker containers; a verification wants about 4 GB of Docker disk |
| Docker Engine, Node 24, git, zip, pnpm 10 | Node 24 because the SQLite module is built for it; `package.json` pins pnpm so a fresh machine does not pick a newer one that skips the build step |
| Outbound HTTPS to `api.anthropic.com`, GitHub, your Jira site, and the package registries the repos use | No inbound port is needed; leave the webhook receiver off unless you want it |
| The workspace and every repo it names, cloned on the machine | The service map points at local paths; see "Put the workspace on the machine" |
| Credentials in Parameter Store, or in files only the factory's user can read | See "Credentials" |

**Run the engine directly on the VM, not inside a container.** It starts sibling containers and bind-mounts host folders into
them, so a path must mean the same thing to the engine and to Docker. Running the engine inside a container would need the
Docker socket and identical host paths, and it adds nothing.

## Steps

1. **Create the VM** and give it an instance role with the policy in `deploy/cloud/iam-policy.json` (read the `/factory/prod/*`
   parameters and decrypt them, nothing else). No access key goes on the machine.
2. **Put the credentials in Parameter Store** as `SecureString`, one parameter per name, you typing the values yourself:
   `/factory/prod/ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, and for Jira `JIRA_EMAIL` and `JIRA_API_TOKEN`. Use an Anthropic workspace
   with a spend limit. The names are the ones `factory secrets list` shows. If you use Amazon Bedrock instead, skip the Anthropic key:
   set `models.provider: bedrock` and let the instance role invoke the models. The role then needs `bedrock:InvokeModel` and
   `bedrock:InvokeModelWithResponseStream` on them, and no model key is stored anywhere (see "Use Amazon Bedrock" in the setup page).
3. **Run the bootstrap script** as root on the VM: `sudo bash deploy/cloud/bootstrap-ubuntu.sh <engine-url> <workspace-url>`. Read it
   first. It installs Docker, Node 24, a compiler and the AWS CLI, makes a `factory` user in the docker group, clones the engine and the
   workspace under `/opt/factory`, installs dependencies, links `node`, `pnpm` and `factory` into `/usr/local/bin` and drops in the
   systemd unit. It starts nothing. It can be run again: each step is skipped when it is already done. The `factory` user has no
   login shell, so run its commands as `sudo -u factory -H bash -c '...'`.
4. **Put the workspace on the machine.** The workspace is a folder (ideally a private git repo) and holds the service map, the
   verification profiles and the sealed cases. Sealed cases are the one part agents must never read: keep them only in a private
   repo and only on machines you trust. Then clone each repo the service map names at the path it gives (for example
   `../my-app` is a sibling of the workspace folder).
5. **Check it:** `sudo -u factory -H env FACTORY_HOME=/var/lib/factory FACTORY_WORKSPACE=/opt/factory/workspace FACTORY_SECRETS_SSM_PATH=/factory/prod AWS_REGION=us-east-1 factory doctor`.
   It says which credentials it found (names only), whether Docker has room, whether a secrets file can be read by other users, and
   flags code that exists only in an owner's checkout. It still runs the checks that do not need Docker when Docker is down. Then
   `factory doctor --sandbox`.
6. **Try one small ticket by hand:** `factory run <TICKET>` with the same environment. Review the draft PR as usual.
7. **Start the service:** edit the three marked lines in `/etc/systemd/system/factory.service`, then
   `systemctl daemon-reload && systemctl enable --now factory`. Logs: `journalctl -u factory`.

## First boot on a new server

A checklist from a dry run on a clean Ubuntu 24.04 machine. Each line says what you should see.

1. Run the bootstrap as root and read its closing lines. It ends with exit 0 and four numbered next steps.

   ```sh
   sudo bash deploy/cloud/bootstrap-ubuntu.sh <engine-url> <workspace-url>
   ```

2. Check that the tools are on the PATH for every user, including under `sudo`. You should see three paths in `/usr/local/bin`.

   ```sh
   sudo -u factory -H bash -lc 'command -v node pnpm factory'
   ```

3. Put the credentials in files or in Parameter Store. A file holds one value, is named after the credential, and is private to the
   factory user. The folder must be private too.

   ```sh
   sudo install -d -m 700 -o factory -g factory /etc/factory/secrets
   sudo -u factory -H bash -c 'umask 077; read -rs -p "ANTHROPIC_API_KEY: " v; printf %s "$v" > /etc/factory/secrets/ANTHROPIC_API_KEY'
   ```

4. Run the doctor with the same variables the service will have. You should see `credential sources` list the folder or the
   Parameter Store path, and no `secret files` failure. A file other users can read fails that line with the `chmod` to run.

   ```sh
   sudo -u factory -H env FACTORY_HOME=/var/lib/factory FACTORY_WORKSPACE=/opt/factory/workspace FACTORY_SECRETS_DIR=/etc/factory/secrets factory doctor
   ```

5. If `docker daemon` fails, read the line. It says whether Docker is not installed, not running, or closed to this user.

   ```sh
   sudo systemctl enable --now docker
   sudo usermod -aG docker factory
   ```

6. Put shared settings where the service reads them. With `FACTORY_HOME` set, `factory setup` and `factory defaults init` write
   `defaults.yaml` in that folder, which is what the unit uses. The factory user's own home folder is hidden from the service.

   ```sh
   sudo -u factory -H env FACTORY_HOME=/var/lib/factory factory setup --non-interactive
   ```

7. Check the unit text before you start the service. No output means no problems.

   ```sh
   systemd-analyze verify /etc/systemd/system/factory.service
   ```

8. Start the service and check it. `health` exits 0 when the service is running and not stalled.

   ```sh
   sudo systemctl daemon-reload && sudo systemctl enable --now factory
   sudo -u factory -H env FACTORY_HOME=/var/lib/factory FACTORY_WORKSPACE=/opt/factory/workspace factory health
   ```

What the dry run found and fixed, so you know what not to expect: the bootstrap had no compiler, so the SQLite module could not
build; Node and pnpm were on no PATH, so the doctor command in step 5 of "Steps" failed under `sudo`; the installer crashed on a pnpm that did not run;
`factory setup` told a server to use the macOS keychain and Docker Desktop; the doctor stopped at the first Docker failure and hid
the credential lines; and a secrets file that anyone could read was used without a word.

## Credentials

The engine looks for each credential in this order: the process environment, the macOS keychain (a Mac only), files in
`FACTORY_SECRETS_DIR` (and `/run/secrets` when it exists, which is where Docker and Kubernetes put secrets), then AWS Parameter
Store under `FACTORY_SECRETS_SSM_PATH`. It reads only the names `factory secrets list` shows, never prints a value, and never
passes one on a command line. The agents never see a real key: they get a placeholder, and the model proxy swaps in the real one.

Other secret managers (Secrets Manager, Vault, 1Password, Doppler) work the same way if you start the service through their
"run with these variables" wrapper. Changing a credential needs a restart of the service; the engine reads them at start.

MCP servers (optional, `mcp/README.md`) use the same sources: a server's token is one of the names `factory secrets list` shows (`LOGROCKET_TOKEN`, `GROUNDCOVER_TOKEN`, `ATLASSIAN_MCP_TOKEN`, `FIGMA_TOKEN`), so at work it comes from the SSM path or the secrets folder, never from a personal machine. A work workspace has its own `mcp/servers.yaml` and its own tokens. Before any of that, and before running the factory on a company machine at all, get the company's approval to send company code to the model API: that decision is separate from MCP and comes first.

Alerts: use a `webhook` or `command` channel in `service.alerts.channels`. A `macos` channel does nothing on Linux, and the doctor says so.

## Keeping it healthy

- `factory health --alert` exits 1 if the service is not running or has stalled; run it from a systemd timer or your monitor.
- `Restart=always` restarts it after a crash; leases and the event log mean a ticket in flight resumes, not restarts.
- State lives in `FACTORY_HOME` and the workspace's `.factory/` folder: use a disk that survives the VM. `factory backup` writes archives
  (`service.backup.dir`); copy them off the machine on a timer, for example `aws s3 sync /var/lib/factory/backups s3://BUCKET/factory/ --sse`.
- The budgets (`budgets.perTicketUsd`, `dailyUsd`) and the kill switch (`factory halt`) work the same as on a Mac.
- Kill switch from outside: create a file named `HALT` in `FACTORY_HOME` (halts every workspace on the machine) or in the workspace's
  `.factory/` folder, or run `factory halt` over SSH. A running ticket stops at its next checkpoint.

## Other ways to run it

| Where | Works? |
|---|---|
| A GitHub Actions self-hosted runner on such a VM (`.github/workflows/factory-run.yml`) | Yes in principle; fake-tested only. Started by hand, with a protected environment |
| GitHub-hosted runners (`ubuntu-latest`) | Not recommended: the sandbox's network and key controls cannot be relied on on a shared runner |
| Fly, Cloud Run, Fargate and other container platforms with no Docker daemon | No: the factory starts sibling containers |
| A Kubernetes pod per task | A larger change (a sandbox port and a shareable state layer); see `docs/proposals/0003-scaling-hosting-and-fleets.md` |

## What a cloud setup changes about the rules

Nothing in the charter changes: agents and tests see only code and synthetic data, the owner reviews every PR, the factory never merges
or deploys by itself, and production credentials never reach an agent container. A VM is another place for the sealed cases and the
API key to leak from, so give it the least access that works: its own role, no inbound ports, and no production credential of any kind.
