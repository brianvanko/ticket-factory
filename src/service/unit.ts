import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inMacProtectedFolders } from '../doctor.js';
import { KNOWN_SECRETS } from '../secrets.js';

export type UnitPlatform = 'launchd' | 'systemd';

export interface UnitInput {
  platform: UnitPlatform;
  /** The workspace `factory serve` runs on. */
  workspace: string;
  /** The engine checkout (where `src/cli.ts` and `node_modules` are). */
  engineRoot: string;
  /** The Node 24 binary: the SQLite module is built for it, so the supervisor must start this one. */
  nodePath: string;
  /** `FACTORY_HOME`: the kill-switch folder and the service's own files. */
  home: string;
  /** Where credentials are read from, as locations only (never a credential): see `locationEnv`. */
  locations?: Record<string, string>;
  /** The systemd `User=`; ignored by launchd, which runs the unit as whoever loads it. */
  user?: string;
}

/**
 * Only places to look for credentials are copied into a unit, never a credential: a mounted secrets folder, a Parameter Store
 * path and its region. The credentials themselves come from the keychain, the environment of the supervisor, those folders and
 * Parameter Store when the service starts. This is the whole list, so a unit cannot pick up anything else from the environment.
 */
export const LOCATION_ENV = ['FACTORY_SECRETS_DIR', 'FACTORY_SECRETS_SSM_PATH', 'AWS_REGION'] as const;

export function locationEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of LOCATION_ENV) if (env[k]) out[k] = env[k]!;
  return out;
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sd = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function check(i: UnitInput): void {
  for (const [k, v] of [['workspace', i.workspace], ['engineRoot', i.engineRoot], ['nodePath', i.nodePath], ['home', i.home]] as const) {
    if (!v || /[\r\n\0]/.test(v)) throw new Error(`${k} must be one non-empty line`);
  }
  for (const [k, v] of Object.entries(i.locations ?? {})) {
    if ((KNOWN_SECRETS as readonly string[]).includes(k)) throw new Error(`${k} is a credential; a unit never carries one`);
    if (!(LOCATION_ENV as readonly string[]).includes(k)) throw new Error(`${k} is not a location the unit may carry`);
    if (/[\r\n\0]/.test(v)) throw new Error(`${k} must be one line`);
  }
}

/** The program the supervisor starts: this machine's Node running the engine's own tsx on `src/cli.ts serve`. */
const program = (i: UnitInput): string[] => [i.nodePath, join(i.engineRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(i.engineRoot, 'src', 'cli.ts'), 'serve'];

export function renderLaunchd(i: UnitInput): string {
  check(i);
  const path = [dirname(i.nodePath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  const env: Record<string, string> = { PATH: path, FACTORY_WORKSPACE: i.workspace, FACTORY_HOME: i.home, ...(i.locations ?? {}) };
  const protectedHere = inMacProtectedFolders({ engine: i.engineRoot, workspace: i.workspace, home: i.home });
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<!-- factory serve under launchd. Save as ~/Library/LaunchAgents/com.factory.serve.plist, then: launchctl load ~/Library/LaunchAgents/com.factory.serve.plist -->',
    '<!-- No credential is in this file. The service reads them from the keychain, the environment or the secrets folders when it starts. -->',
    ...(protectedHere.length > 0 ? [`<!-- Note: ${xml(protectedHere.join('; '))} sit in a folder macOS hides from launchd agents (Desktop, Documents, Downloads). Give the node binary Full Disk Access, or move them. -->`] : []),
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key><string>com.factory.serve</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...program(i).map((a) => `    <string>${xml(a)}</string>`),
    '  </array>',
    `  <key>WorkingDirectory</key><string>${xml(i.engineRoot)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`),
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>ThrottleInterval</key><integer>30</integer>',
    '  <!-- A stop gives a running ticket this long to reach a checkpoint before launchd kills it. -->',
    '  <key>ExitTimeOut</key><integer>300</integer>',
    `  <key>StandardOutPath</key><string>${xml(join(i.home, 'serve.log'))}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(join(i.home, 'serve.log'))}</string>`,
    '</dict>',
    '</plist>',
    '',
  ];
  return lines.join('\n');
}

export function renderSystemd(i: UnitInput): string {
  check(i);
  const path = [dirname(i.nodePath), '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  const env: Record<string, string> = { FACTORY_WORKSPACE: i.workspace, FACTORY_HOME: i.home, ...(i.locations ?? {}), PATH: path };
  const lines = [
    '# factory serve under systemd. Save as /etc/systemd/system/factory.service, then: sudo systemctl daemon-reload && sudo systemctl enable --now factory',
    '# No credential is in this file. The service reads them from its environment, a secrets folder or AWS Parameter Store when it starts.',
    '[Unit]',
    'Description=factory service (one workspace)',
    'After=network-online.target docker.service',
    'Wants=network-online.target',
    'Requires=docker.service',
    '',
    '[Service]',
    'Type=simple',
    `# A normal user in the docker group that owns the engine, the workspace and the state folder. Not root.`,
    `User=${i.user ?? 'factory'}`,
    `WorkingDirectory=${i.engineRoot}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${sd(`${k}=${v}`)}`),
    `ExecStart=${program(i).map(sd).join(' ')}`,
    'Restart=always',
    'RestartSec=10',
    '# On a stop the service lets a running ticket reach its next checkpoint and queues it again; give it time.',
    'TimeoutStopSec=300',
    'KillSignal=SIGTERM',
    'NoNewPrivileges=true',
    'PrivateTmp=true',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ];
  return lines.join('\n');
}

export const renderUnit = (i: UnitInput): string => (i.platform === 'launchd' ? renderLaunchd(i) : renderSystemd(i));

/**
 * Homebrew installs Node under a versioned folder (`/opt/homebrew/Cellar/node@24/24.18.1/bin/node`) and keeps a stable link to it
 * (`/opt/homebrew/opt/node@24/bin/node`). A unit that names the versioned path breaks at the next `brew upgrade`, so use the link when it exists.
 */
export function stableNodePath(execPath: string, exists: (p: string) => boolean = existsSync): string {
  const m = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!m) return execPath;
  const link = `${m[1]}/opt/${m[2]}/bin/node`;
  return exists(link) ? link : execPath;
}
