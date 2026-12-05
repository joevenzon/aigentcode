import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { requestHash } from './permissions';

export interface BashConfiguration { enabled: boolean; windowsPath: string; linuxPath: string; launchFingerprint?: string }
export interface BashHost { platform: string; remote?: string; home: string; path: string; environment: NodeJS.ProcessEnv }
export interface BashSource {
  shellPath: string; shellType: 'bash' | 'git-bash'; shellArgs: string[];
  initialDirectory: string; host: string; fingerprint: string; env?: Record<string, string>;
}
export interface BashAvailability { status: string; source?: BashSource }

/** Describes the workspace extension host without consulting the desktop's terminal profile. */
export function localBashHost(remote?: string): BashHost {
  return { platform: process.platform, remote, home: homedir(), path: process.env.PATH ?? '', environment: process.env };
}

/**
 * Returns Bash launch arguments that VS Code accepts for automatic shell integration injection.
 * VS Code injects into Bash only when the arguments are empty or a single login flag once
 * `-i`/`--interactive` are ignored; any other form launches without integration, so commands never dispatch.
 * Linux uses no arguments, matching VS Code's default terminal: the injected init file sources ~/.bashrc
 * and the pty keeps the shell interactive. Git Bash keeps its login profile.
 */
export function bashLaunchArgs(windows: boolean): string[] {
  return windows ? ['--login', '-i'] : [];
}

/** Resolves a host-local executable; discovery never runs a shell or installs software. */
export function discoverBash(config: BashConfiguration, workspace: string, directory: string | undefined,
  host: BashHost = localBashHost()): BashAvailability {
  if (!config.enabled) return { status: 'Disabled in aigent.bash.enabled.' };
  if (!['win32', 'linux'].includes(host.platform) || (host.platform === 'win32' && host.remote)) {
    return { status: 'Unavailable: Bash supports local Windows Git Bash and Linux workspace hosts.' };
  }

  // Windows candidates must belong to Git for Windows, excluding WSL and GUI launchers.
  const windows = host.platform === 'win32';
  const override = windows ? config.windowsPath : config.linuxPath;
  const candidates = windows ? [
    join(host.environment.ProgramW6432 ?? 'C:/Program Files', 'Git/bin/bash.exe'),
    join(host.environment.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe'),
    join(host.environment['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Git/bin/bash.exe'),
    join(host.environment.LOCALAPPDATA ?? join(host.home, 'AppData/Local'), 'Programs/Git/bin/bash.exe'),
    ...host.path.split(delimiter).filter(Boolean).flatMap(entry => [
      join(dirname(entry), 'bin/bash.exe'), join(dirname(dirname(entry)), 'bin/bash.exe')
    ])
  ] : ['/bin/bash', '/usr/bin/bash', ...host.path.split(':').filter(Boolean).map(entry => join(entry, 'bash'))];

  for (const candidate of override ? [override] : candidates) {
    try {
      if (!isAbsolute(candidate) || !statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      const shellPath = realpathSync(candidate);
      if (windows) {
        if (!/[\\/]bin[\\/]bash\.exe$/i.test(shellPath)) continue;
        const root = dirname(dirname(shellPath));
        if (!statSync(join(root, 'cmd/git.exe')).isFile() || !statSync(join(root, 'usr/bin/bash.exe')).isFile()) continue;
      }

      // Launch options, host, configuration, workspace, and executable revision bind capabilities.
      const source = {
        shellPath, shellType: windows ? 'git-bash' as const : 'bash' as const,
        shellArgs: bashLaunchArgs(windows), initialDirectory: directory ?? host.home,
        host: `${host.platform}:${host.remote ?? 'local'}`, ...(windows ? { env: { CHERE_INVOKING: '1' } } : {})
      };
      const executable = statSync(shellPath);
      return { status: `Ready: ${source.shellType} on ${source.host}`, source: { ...source,
        fingerprint: requestHash({ implementation: 1, config, workspace, ...source,
          inheritedEnvironment: requestHash(host.environment),
          executable: { size: executable.size, modified: executable.mtimeMs } }) } };
    } catch { /* Try the next installation; an explicit override never falls back. */ }
  }
  return { status: override ? 'Unavailable: configured Bash path is not a valid executable for this host.'
    : `Unavailable: ${windows ? 'Git for Windows' : 'Bash'} was not found. Configure a user-level Bash path.` };
}

/** Quotes validated NUL-free source as one Bash ANSI-C string for evaluation in the current shell. */
export function bashEnvelope(source: string): string {
  const escaped = source.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t').replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g,
      character => [...Buffer.from(character, 'utf8')].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join(''));
  return `builtin eval -- $'${escaped}'`;
}

/** Removes terminal control sequences across chunk boundaries with constant parser state. */
export class TerminalText {
  private state: 'text' | 'escape' | 'escapeIntermediate' | 'csi' | 'string' | 'stringEscape' = 'text';
  private carriageReturn = false;

  /** Produces normalized combined terminal text; control payloads are never interpreted as results. */
  push(chunk: string, maxChars = Number.MAX_SAFE_INTEGER): string {
    const output: string[] = [];
    let length = 0;
    const write = (value: string) => {
      if (length >= maxChars) return;
      const retained = value.slice(0, maxChars - length);
      output.push(retained); length += retained.length;
    };
    for (const character of chunk) {
      if (this.state === 'stringEscape') {
        this.state = character === '\\' ? 'text' : 'string';
        continue;
      }
      if (this.state === 'string') {
        if (character === '\x07' || character === '\x9c') this.state = 'text';
        else if (character === '\x1b') this.state = 'stringEscape';
        continue;
      }
      if (this.state === 'csi') {
        if (character >= '@' && character <= '~') this.state = 'text';
        continue;
      }
      if (this.state === 'escapeIntermediate') {
        if (character >= '0' && character <= '~') this.state = 'text';
        continue;
      }
      if (this.state === 'escape') {
        this.state = character === '[' ? 'csi' : [']', 'P', '^', '_', 'X'].includes(character) ? 'string'
          : character >= ' ' && character <= '/' ? 'escapeIntermediate' : 'text';
        continue;
      }

      // CRLF becomes one newline, including when split between read chunks.
      if (this.carriageReturn) {
        write('\n');
        this.carriageReturn = false;
        if (character === '\n') continue;
      }
      if (character === '\r') this.carriageReturn = true;
      else if (character === '\x1b') this.state = 'escape';
      else if (character === '\x9b') this.state = 'csi';
      else if (['\x90', '\x9d', '\x9e', '\x9f'].includes(character)) this.state = 'string';
      else if (character === '\n' || character === '\t' || character >= ' ' && !/[\x7f-\x9f]/.test(character)) write(character);
    }
    return output.join('');
  }

  /** Flushes a trailing carriage return without retaining incomplete escape payloads. */
  finish(): string { const result = this.carriageReturn ? '\n' : ''; this.carriageReturn = false; return result; }
}

/** Compares known shell directories using host path normalization. */
export function sameDirectory(a: string, b: string): boolean {
  return process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
}
