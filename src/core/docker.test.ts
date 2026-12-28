import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./exec.js', () => ({
  execSafe: vi.fn(),
}));

import { execSafe } from './exec';
import { listContainers, inspectContainer, getContainerLogs, getContainersByCompose, composeBuild, composeBuildResult } from './docker';

const mockedExec = vi.mocked(execSafe);

function makeExecResult(stdout: string, ok = true) {
  return { stdout, stderr: '', exitCode: ok ? 0 : 1, ok };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('listContainers', () => {
  it('returns empty array when docker ps fails', () => {
    mockedExec.mockReturnValue(makeExecResult('', false));
    expect(listContainers()).toEqual([]);
  });

  it('returns empty array when stdout is empty', () => {
    mockedExec.mockReturnValue(makeExecResult(''));
    expect(listContainers()).toEqual([]);
  });

  it('parses a single running container', () => {
    mockedExec.mockReturnValue(makeExecResult('myapp\tUp 2 hours\t0.0.0.0:3000->3000/tcp\tmyapp:latest'));
    const result = listContainers();
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('myapp');
    expect(result[0].status).toBe('Up 2 hours');
    expect(result[0].ports).toBe('0.0.0.0:3000->3000/tcp');
    expect(result[0].image).toBe('myapp:latest');
    expect(result[0].health).toBe('none');
  });

  it('parses health status as healthy', () => {
    mockedExec.mockReturnValue(makeExecResult('app\tUp 1 hour (healthy)\t\tapp:latest'));
    const result = listContainers();
    expect(result[0].health).toBe('healthy');
  });

  it('parses health status as unhealthy', () => {
    mockedExec.mockReturnValue(makeExecResult('app\tUp 30 minutes (unhealthy)\t\tapp:latest'));
    const result = listContainers();
    expect(result[0].health).toBe('unhealthy');
  });

  it('parses health status as starting', () => {
    mockedExec.mockReturnValue(makeExecResult('app\tUp 5 seconds (health: starting)\t\tapp:latest'));
    const result = listContainers();
    expect(result[0].health).toBe('starting');
  });

  it('extracts uptime by stripping health from status', () => {
    mockedExec.mockReturnValue(makeExecResult('app\tUp 2 hours (healthy)\t\tapp:latest'));
    const result = listContainers();
    expect(result[0].uptime).toBe('2 hours');
  });

  it('parses multiple containers', () => {
    mockedExec.mockReturnValue(makeExecResult(
      'app-a\tUp 2 hours\t\tapp-a:latest\napp-b\tUp 1 hour (healthy)\t3000/tcp\tapp-b:1.0',
    ));
    const result = listContainers();
    expect(result).toHaveLength(2);
    expect(result[0].name).toBe('app-a');
    expect(result[1].name).toBe('app-b');
    expect(result[1].health).toBe('healthy');
  });

  it('handles missing ports/image columns gracefully', () => {
    mockedExec.mockReturnValue(makeExecResult('myapp\tUp 1 hour\t\t'));
    const result = listContainers();
    expect(result[0].ports).toBe('');
    expect(result[0].image).toBe('');
  });
});

describe('inspectContainer', () => {
  it('returns null when exec fails', () => {
    mockedExec.mockReturnValue(makeExecResult('', false));
    expect(inspectContainer('nonexistent')).toBeNull();
  });

  it('parses valid JSON object', () => {
    mockedExec.mockReturnValue(makeExecResult('{"Id":"abc123","Name":"/myapp"}'));
    const result = inspectContainer('myapp');
    expect(result).toEqual({ Id: 'abc123', Name: '/myapp' });
  });

  it('returns first element when JSON is an array (docker inspect returns array)', () => {
    mockedExec.mockReturnValue(makeExecResult('[{"Id":"abc123","Name":"/myapp"}]'));
    const result = inspectContainer('myapp');
    expect(result).toEqual({ Id: 'abc123', Name: '/myapp' });
  });

  it('returns null for invalid JSON', () => {
    mockedExec.mockReturnValue(makeExecResult('not-valid-json'));
    expect(inspectContainer('myapp')).toBeNull();
  });

  it('returns null for empty stdout', () => {
    mockedExec.mockReturnValue(makeExecResult('[]'));
    // An empty array would return undefined (index 0 of empty array)
    const result = inspectContainer('myapp');
    expect(result).toBeUndefined();
  });
});

describe('getContainerLogs', () => {
  it('returns stdout when command succeeds', () => {
    mockedExec.mockReturnValue(makeExecResult('log line 1\nlog line 2'));
    const result = getContainerLogs('myapp');
    expect(result).toBe('log line 1\nlog line 2');
  });

  it('returns stderr when stdout is empty but ok', () => {
    mockedExec.mockReturnValue({ stdout: '', stderr: 'some stderr output', exitCode: 0, ok: true });
    const result = getContainerLogs('myapp');
    expect(result).toBe('some stderr output');
  });

  it('returns stderr when command fails', () => {
    mockedExec.mockReturnValue({ stdout: '', stderr: 'No such container', exitCode: 1, ok: false });
    const result = getContainerLogs('nonexistent');
    expect(result).toBe('No such container');
  });

  it('returns fallback message when both stdout and stderr are empty on failure', () => {
    mockedExec.mockReturnValue({ stdout: '', stderr: '', exitCode: 1, ok: false });
    const result = getContainerLogs('myapp');
    expect(result).toBe('No logs available');
  });

  it('passes lines parameter to docker logs', () => {
    mockedExec.mockReturnValue(makeExecResult('logs'));
    getContainerLogs('myapp', 50);
    expect(mockedExec).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['--tail', '50']),
      expect.any(Object),
    );
  });

  // this is the plain-tail path used by `fleet logs <app>` and the deprecated
  // fleet_logs mcp tool. it bypasses readContainerLogs, so it has to redact on
  // its own or it is a hole straight around log redaction.
  it('redacts secrets by default', () => {
    mockedExec.mockReturnValue(makeExecResult('GH_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz'));
    const result = getContainerLogs('myapp');
    expect(result).not.toContain('ghp_1234567890');
    expect(result).toMatch(/^GH_TOKEN=\[REDACTED:provider_token#[0-9a-f]{4}\]$/);
  });

  it('honours a redaction config that opts out', () => {
    mockedExec.mockReturnValue(makeExecResult('GH_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz'));
    const result = getContainerLogs('myapp', 100, { enabled: false });
    expect(result).toBe('GH_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz');
  });

  it('redacts the stderr failure path too', () => {
    mockedExec.mockReturnValue({ stdout: '', stderr: 'auth failed for alice@example.com', exitCode: 1, ok: false });
    expect(getContainerLogs('myapp')).not.toContain('alice@example.com');
  });
});

describe('getContainersByCompose', () => {
  it('returns empty array when exec fails', () => {
    mockedExec.mockReturnValue(makeExecResult('', false));
    expect(getContainersByCompose('/opt/app', null)).toEqual([]);
  });

  it('returns container names split by newline', () => {
    mockedExec.mockReturnValue(makeExecResult('container-a\ncontainer-b\ncontainer-c'));
    const result = getContainersByCompose('/opt/app', null);
    expect(result).toEqual(['container-a', 'container-b', 'container-c']);
  });

  it('includes -f flag when composeFile is provided', () => {
    mockedExec.mockReturnValue(makeExecResult(''));
    getContainersByCompose('/opt/app', 'docker-compose.prod.yml');
    expect(mockedExec).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining(['-f', 'docker-compose.prod.yml']),
      expect.any(Object),
    );
  });

  it('does not include -f flag when composeFile is null', () => {
    mockedExec.mockReturnValue(makeExecResult(''));
    getContainersByCompose('/opt/app', null);
    const call = mockedExec.mock.calls[0];
    expect(call[1]).not.toContain('-f');
  });

  it('filters empty lines from output', () => {
    mockedExec.mockReturnValue(makeExecResult('container-a\n\ncontainer-b\n'));
    const result = getContainersByCompose('/opt/app', null);
    expect(result).toEqual(['container-a', 'container-b']);
  });
});

describe('composeBuild previous-image tagging', () => {
  it('retags existing image as fleet-previous before building', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('sample-app:latest'))       // compose config --images
      .mockReturnValueOnce(makeExecResult(''))                        // docker image inspect (ok)
      .mockReturnValueOnce(makeExecResult(''))                        // docker tag
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build

    const result = composeBuild('/tmp/sample', null, 'sample-app');
    expect(result).toBe(true);

    const tagCall = mockedExec.mock.calls.find(
      call => call[1][0] === 'tag',
    );
    expect(tagCall).toBeDefined();
    expect(tagCall![1]).toEqual(['tag', 'sample-app:latest', 'sample-app:fleet-previous']);
  });

  it('skips retag when no existing image (first build)', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('sample-app:latest'))       // compose config --images
      .mockReturnValueOnce(makeExecResult('', false))                 // docker image inspect (fails)
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build

    const result = composeBuild('/tmp/sample', null, 'sample-app');
    expect(result).toBe(true);

    const tagCall = mockedExec.mock.calls.find(
      call => call[1][0] === 'tag',
    );
    expect(tagCall).toBeUndefined();
  });

  it('build succeeds even when retag fails', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('sample-app:latest'))       // compose config --images
      .mockReturnValueOnce(makeExecResult(''))                        // docker image inspect (ok)
      .mockReturnValueOnce(makeExecResult('', false))                 // docker tag (fails)
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build

    const result = composeBuild('/tmp/sample', null, 'sample-app');
    expect(result).toBe(true);
  });
});

// compose v5 sends the step log to stdout, so stderr ends with the one line that names the cause
function buildStderr(cause: string): string {
  return ` Image sample-app:latest Building \nDockerfile:1\n\n--------------------\n\n${cause}`;
}

const LOCAL_ONLY_BASE = buildStderr(
  'failed to solve: local-only-base:latest: failed to resolve source metadata for docker.io/library/local-only-base:latest: ' +
  'pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed',
);
const REGISTRY_UNREACHABLE = buildStderr(
  'failed to solve: node:26-slim: failed to resolve source metadata for docker.io/library/node:26-slim: failed to do request: ' +
  'Head "https://registry-1.docker.io/v2/library/node/manifests/26-slim": dial tcp: lookup registry-1.docker.io: no such host',
);
const RATE_LIMITED = buildStderr(
  'failed to solve: node:26-slim: failed to resolve source metadata for docker.io/library/node:26-slim: unexpected status from HEAD request to ' +
  'https://registry-1.docker.io/v2/library/node/manifests/26-slim: 429 Too Many Requests',
);
const STEP_FAILED = buildStderr(
  'failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1',
);
const STEP_FAILED_CLASSIC = "The command '/bin/sh -c npm run build' returned a non-zero code: 1";

function buildFailure(stderr: string) {
  return { stdout: '', stderr, exitCode: 1, ok: false };
}

function buildCalls() {
  return mockedExec.mock.calls.filter(call => call[1].includes('build'));
}

describe('composeBuildResult base image refresh', () => {
  // clearAllMocks keeps queued return values, and a build that stops early leaves one behind
  beforeEach(() => {
    mockedExec.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks docker for the current base image', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images (fails, so no retag)
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build --pull

    const result = composeBuildResult('/tmp/sample', null);

    expect(result).toEqual({ ok: true });
    expect(buildCalls()).toHaveLength(1);
    expect(buildCalls()[0][1]).toEqual(['compose', 'build', '--pull']);
  });

  it('keeps the compose file flag before the build command', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build --pull

    composeBuildResult('/tmp/sample', 'docker-compose.prod.yml');

    expect(buildCalls()[0][1]).toEqual(['compose', '-f', 'docker-compose.prod.yml', 'build', '--pull']);
  });

  it.each([
    ['the base image exists only on this host', LOCAL_ONLY_BASE, 'pull access denied'],
    ['the registry is unreachable', REGISTRY_UNREACHABLE, 'no such host'],
    ['the registry limits the pull rate', RATE_LIMITED, '429 Too Many Requests'],
  ])('builds from the local base image when %s', (_case, stderr, cause) => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images
      .mockReturnValueOnce(buildFailure(stderr))                      // docker compose build --pull
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build

    const result = composeBuildResult('/tmp/sample', null);

    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.warning).toMatch(/base image not refreshed/i);
    expect(result.warning).toContain(cause);
    expect(buildCalls()).toHaveLength(2);
    expect(buildCalls()[1][1]).toEqual(['compose', 'build']);
  });

  it('stays a successful build for the boolean caller when it falls back', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images
      .mockReturnValueOnce(buildFailure(LOCAL_ONLY_BASE))             // docker compose build --pull
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build

    expect(composeBuild('/tmp/sample', null)).toBe(true);
  });

  it.each([
    ['buildkit', STEP_FAILED],
    ['the classic builder', STEP_FAILED_CLASSIC],
  ])('reports a failed build step from %s and does not build again', (_builder, stderr) => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images
      .mockReturnValueOnce(buildFailure(stderr));                     // docker compose build --pull

    const result = composeBuildResult('/tmp/sample', null);

    expect(result).toEqual({ ok: false, error: stderr });
    expect(buildCalls()).toHaveLength(1);
  });

  it('reports the failure of the local build when that build fails too', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images
      .mockReturnValueOnce(buildFailure(REGISTRY_UNREACHABLE))        // docker compose build --pull
      .mockReturnValueOnce(buildFailure(STEP_FAILED));                // docker compose build

    const result = composeBuildResult('/tmp/sample', null);

    expect(result).toEqual({ ok: false, error: STEP_FAILED });
    expect(result.warning).toBeUndefined();
  });

  it('gives the local build only the time that the first build left', () => {
    vi.useFakeTimers();
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images
      .mockImplementationOnce(() => {                                 // docker compose build --pull
        vi.advanceTimersByTime(100_000);
        return buildFailure(REGISTRY_UNREACHABLE);
      })
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build

    const result = composeBuildResult('/tmp/sample', null);

    expect(result.ok).toBe(true);
    expect(buildCalls()[0][2]).toMatchObject({ timeout: 300_000 });
    expect(buildCalls()[1][2]).toMatchObject({ timeout: 200_000 });
  });

  it('does not build again when the first build used all the time', () => {
    vi.useFakeTimers();
    mockedExec
      .mockReturnValueOnce(makeExecResult('', false))                 // compose config --images
      .mockImplementationOnce(() => {                                 // docker compose build --pull
        vi.advanceTimersByTime(300_000);
        return buildFailure('spawnSync docker ETIMEDOUT');
      });

    const result = composeBuildResult('/tmp/sample', null);

    expect(result).toEqual({ ok: false, error: 'spawnSync docker ETIMEDOUT' });
    expect(buildCalls()).toHaveLength(1);
  });

  it('tags the previous image once when it builds twice', () => {
    mockedExec
      .mockReturnValueOnce(makeExecResult('sample-app:latest'))       // compose config --images
      .mockReturnValueOnce(makeExecResult(''))                        // docker image inspect (ok)
      .mockReturnValueOnce(makeExecResult(''))                        // docker tag
      .mockReturnValueOnce(buildFailure(LOCAL_ONLY_BASE))             // docker compose build --pull
      .mockReturnValueOnce(makeExecResult(''));                       // docker compose build

    const result = composeBuildResult('/tmp/sample', null);

    expect(result.ok).toBe(true);
    const tagCalls = mockedExec.mock.calls.filter(call => call[1][0] === 'tag');
    expect(tagCalls).toHaveLength(1);
    expect(tagCalls[0][1]).toEqual(['tag', 'sample-app:latest', 'sample-app:fleet-previous']);
    expect(mockedExec.mock.calls.findIndex(call => call[1][0] === 'tag'))
      .toBeLessThan(mockedExec.mock.calls.findIndex(call => call[1].includes('build')));
  });
});
