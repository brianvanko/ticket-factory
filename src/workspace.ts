import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Creates an empty workspace: the folder that holds one group of projects' settings, service map, verification
 * profiles and journeys, sealed cases, stack additions and state. The engine (this repo) stays free of any
 * project's files, so it can be shared; a workspace is private to whoever owns the projects.
 */
export function initWorkspace(dir: string): string {
  if (existsSync(join(dir, 'service-map.yaml'))) throw new Error(`${dir} already holds a workspace (service-map.yaml exists)`);
  for (const sub of ['verification/profiles', 'verification/journeys', 'sealed', 'stack/dockerfiles', 'stack/seed']) mkdirSync(join(dir, sub), { recursive: true });
  for (const keep of ['verification/profiles', 'verification/journeys', 'stack/dockerfiles', 'stack/seed']) writeFileSync(join(dir, keep, '.gitkeep'), '');
  // Only what differs from the engine's and the machine's defaults (`factory defaults init`) belongs here.
  writeFileSync(
    join(dir, 'factory.config.yaml'),
    `# Settings for this workspace only. Everything not listed here comes from ~/.factory/defaults.yaml (shared settings) and the engine's defaults.
# Examples of what belongs here:
# security:
#   dependencyBumps: { enabled: true, repos: [my-repo] }
# service:
#   triggers:
#     - { type: vulnerability, everyHours: 24, repos: [my-repo] }
`,
  );
  writeFileSync(
    join(dir, 'service-map.yaml'),
    `# Which repos this workspace covers, how to check each, and who calls whom. Paths are relative to this folder.
# See the engine's fixtures/workspace/service-map.yaml for a complete example.
repos: {}
#  my-service:
#    path: ../my-service
#    github: my-org/my-service
#    defaultBranch: main
#    service: my-service
#    consumes: []
#    commands: { install: "...", l0: "...", l1: "...", testFiles: "..." }
#    stack:
#      dockerfile: stack/dockerfiles/my-service.Dockerfile   # relative to this folder
#      imageEnv: MY_SERVICE_IMAGE
#      l3: { profile: my-service, journeys: l3-my-service }
`,
  );
  writeFileSync(
    join(dir, 'stack', 'compose.yaml'),
    `# This workspace's services, merged over the engine's base stack (network "stack", the journey runner, mock API).
# Give each service a profile, attach it to the "stack" network, and add its journey targets to the journey service:
#
# services:
#   my-api:
#     image: \${MY_SERVICE_IMAGE:-missing}
#     profiles: [my-service]
#     networks: [stack]
#     volumes: ["\${FACTORY_WORKSPACE_DIR}/stack/seed/data.sql:/seed/data.sql:ro"]   # use FACTORY_WORKSPACE_DIR for paths
#   journey:
#     environment:
#       TARGET_my_api: http://my-api:8000
services: {}
`,
  );
  writeFileSync(join(dir, 'sealed', 'README.md'), 'Sealed cases: journey files that no coding agent ever sees. A person writes them, or approves drafts of them. One folder per repo or stack, named in the service map by `stack.l4.sealed`.\n`proposed/<repo>/` is the quarantine for cases that `factory discover` drafted. The plane never runs it. Read the drafts with `factory sealed show <repo>`, then approve or reject them.\nKeep this folder in a private repo.\n');
  writeFileSync(join(dir, '.gitignore'), '.factory/\n');
  writeFileSync(
    join(dir, 'README.md'),
    `# Factory workspace

Everything about one group of projects: settings (\`factory.config.yaml\`), \`service-map.yaml\`, \`verification/\`
(profiles and journeys), \`sealed/\` (hidden cases), \`stack/\` (Dockerfiles, seed data, compose additions) and \`.factory/\` (state, git-ignored).

Run the factory engine against it:

    factory --workspace <this folder> doctor
    factory --workspace <this folder> verify --plan plan.json --repo name=<base>..<head>

Keep this folder in its own private repository. The engine never contains project files.
`,
  );
  if (spawnSync('git', ['init', '-q', dir]).status !== 0) throw new Error('git init failed');
  return dir;
}
