import { readFileSync, existsSync } from 'node:fs';

import { execSafe, type ExecResult } from './exec';
import { redactText, type RedactionConfig, type RedactionUserConfig } from './redaction';

const SECRETS_BASE = '/run/fleet-secrets';

function loadEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const vars: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq);
    let val = trimmed.slice(eq + 1);
    // Strip surrounding quotes
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

export interface ContainerInfo {
  name: string;
  status: string;
  health: string;
  ports: string;
  image: string;
  uptime: string;
}

export function listContainers(): ContainerInfo[] {
  const result = execSafe('docker', [
    'ps', '--format', '{{.Names}}\t{{.Status}}\t{{.Ports}}\t{{.Image}}',
  ], { timeout: 10_000 });
  if (!result.ok || !result.stdout) return [];

  return result.stdout.split('\n').map(line => {
    const [name, rawStatus, ports, image] = line.split('\t');
    const health = rawStatus.includes('(healthy)') ? 'healthy'
      : rawStatus.includes('(unhealthy)') ? 'unhealthy'
      : rawStatus.includes('(health:') ? 'starting'
      : 'none';
    const uptime = rawStatus.replace(/\s*\(.*?\)\s*/g, '').replace(/^Up\s+/, '');
    return { name, status: rawStatus, health, ports: ports ?? '', image: image ?? '', uptime };
  });
}

export function getContainersByCompose(composePath: string, composeFile: string | null): string[] {
  const args = ['compose', ...(composeFile ? ['-f', composeFile] : []), 'ps', '--format', '{{.Names}}'];
  const result = execSafe('docker', args, { cwd: composePath, timeout: 10_000 });
  if (!result.ok || !result.stdout) return [];
  return result.stdout.split('\n').filter(Boolean);
}

/**
 * Plain tail. This is the path `fleet logs <app>` and the deprecated
 * `fleet_logs` MCP tool take, so it redacts too — otherwise it would be a hole
 * straight around readContainerLogs' redaction.
 */
export function getContainerLogs(
  container: string,
  lines = 100,
  redaction?: RedactionConfig | RedactionUserConfig | null,
): string {
  const result = execSafe('docker', ['logs', '--tail', String(lines), container], { timeout: 15_000 });
  const raw = result.ok ? (result.stdout || result.stderr) : result.stderr || 'No logs available';
  return redactText(raw, redaction).text;
}

function resolveImageName(composePath: string, composeFile: string | null): string | null {
  const args = ['compose', ...(composeFile ? ['-f', composeFile] : []), 'config', '--images'];
  const r = execSafe('docker', args, { cwd: composePath, timeout: 15_000 });
  if (!r.ok) return null;
  const first = r.stdout.split('\n').filter(Boolean)[0];
  return first ?? null;
}

function imageExists(image: string): boolean {
  return execSafe('docker', ['image', 'inspect', image], { timeout: 10_000 }).ok;
}

export interface ComposeBuildResult {
  ok: boolean;
  error?: string;
  warning?: string;
}

const BUILD_TIMEOUT_MS = 300_000;

// a failed dockerfile step means the base image resolved, so it is a build error to report and not a pull failure
const STEP_FAILED = /did not complete successfully|returned a non-zero code/;

function buildFailure(result: ExecResult): ComposeBuildResult {
  return { ok: false, error: result.stderr || `docker compose build failed (exit ${result.exitCode})` };
}

function lastLine(text: string): string {
  return text.split('\n').map(line => line.trim()).filter(Boolean).pop() ?? '';
}

export function composeBuild(composePath: string, composeFile: string | null, appName?: string): boolean {
  return composeBuildResult(composePath, composeFile, appName).ok;
}

/**
 * like composeBuild but keeps the failure detail. callers that surface errors
 * to a human or through mcp need docker's stderr (the actual build error)
 * rather than a bare boolean.
 */
export function composeBuildResult(composePath: string, composeFile: string | null, appName?: string): ComposeBuildResult {
  const image = resolveImageName(composePath, composeFile);
  if (image && imageExists(image)) {
    const lastColon = image.lastIndexOf(':');
    const base = lastColon > 0 ? image.slice(0, lastColon) : image;
    const previous = `${base}:fleet-previous`;
    execSafe('docker', ['tag', image, previous], { timeout: 10_000 });
    // intentional: retag failure does not block build
  }
  const args = ['compose', ...(composeFile ? ['-f', composeFile] : []), 'build'];
  const env = appName ? loadEnvFile(`${SECRETS_BASE}/${appName}/.env`) : {};
  const build = (flags: string[], timeout: number): ExecResult => execSafe('docker', [...args, ...flags], {
    cwd: composePath,
    timeout,
    env: Object.keys(env).length > 0 ? env : undefined,
  });

  // without --pull docker builds on the base image already on the host and never fetches a patched one
  const started = Date.now();
  const pulled = build(['--pull'], BUILD_TIMEOUT_MS);
  if (pulled.ok) return { ok: true };

  // both builds share one limit so that a boot start stays inside the systemd start timeout
  const remaining = BUILD_TIMEOUT_MS - (Date.now() - started);
  if (STEP_FAILED.test(pulled.stderr) || remaining <= 0) return buildFailure(pulled);

  // --pull has no fallback of its own for a base image that only this host has, or for a registry that is down
  const local = build([], remaining);
  if (!local.ok) return buildFailure(local);
  return {
    ok: true,
    warning: 'Base image not refreshed: the build with --pull failed, so the image was built from the copy on this host. ' +
      `Cause: ${lastLine(pulled.stderr) || `exit ${pulled.exitCode}`}`,
  };
}

// --remove-orphans covers the one job the ExecStartPre teardown used to do:
// "up -d" recreates and reconciles, but it only warns about a container whose
// service has been deleted from the compose file. that orphan keeps its
// published port bound and blocks whatever replaces it.
export function composeUp(composePath: string, composeFile: string | null): boolean {
  const args = [
    'compose', ...(composeFile ? ['-f', composeFile] : []),
    'up', '-d', '--force-recreate', '--remove-orphans',
  ];
  const result = execSafe('docker', args, { cwd: composePath, timeout: 120_000 });
  return result.ok;
}

export function composeDown(composePath: string, composeFile: string | null): boolean {
  const args = ['compose', ...(composeFile ? ['-f', composeFile] : []), 'down'];
  const result = execSafe('docker', args, { cwd: composePath, timeout: 60_000 });
  return result.ok;
}

export function inspectContainer(name: string): Record<string, unknown> | null {
  const result = execSafe('docker', ['inspect', name], { timeout: 10_000 });
  if (!result.ok) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    return null;
  }
}
