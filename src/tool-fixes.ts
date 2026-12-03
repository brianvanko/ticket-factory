/** What to do about a missing tool, for the machine the person is on. A Mac and a Linux server need different steps. */
export function fixFor(tool: 'Node' | 'git' | 'Docker' | 'Docker Compose', platform: string): string {
  const mac = platform === 'darwin';
  switch (tool) {
    case 'Node':
      return mac ? 'Install Node 22 or later from https://nodejs.org, or run `brew install node@24`.' : 'Install Node 22 or later from https://nodejs.org. On a server, deploy/cloud/bootstrap-ubuntu.sh installs it.';
    case 'git':
      return mac ? 'Install git. On a Mac run `xcode-select --install`.' : 'Install git: `sudo apt-get install git`.';
    case 'Docker':
      return mac
        ? 'Start Docker Desktop, or install it from https://docs.docker.com/get-docker/.'
        : 'Install Docker Engine (https://docs.docker.com/engine/install/), then run `sudo systemctl enable --now docker` and `sudo usermod -aG docker $USER`, and log in again so the docker group applies.';
    case 'Docker Compose':
      return mac ? 'Update Docker Desktop. The factory needs Compose version 2.' : 'Install the Compose plugin: `sudo apt-get install docker-compose-plugin`. The factory needs Compose version 2.';
  }
}
