import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return { ...actual, existsSync: vi.fn() };
});

vi.mock('../core/registry.js', () => ({
  load: vi.fn(),
  save: vi.fn(),
  findApp: vi.fn(),
}));

vi.mock('../core/docker.js', () => ({
  composeBuildResult: vi.fn(),
  composeUp: vi.fn(),
  composeDown: vi.fn(),
}));

vi.mock('../core/systemd.js', () => ({
  startService: vi.fn(),
  restartService: vi.fn(),
  getServiceStatus: vi.fn(),
}));

vi.mock('../ui/output.js', () => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  heading: vi.fn(),
}));

vi.mock('./add.js', () => ({
  addCommand: { run: vi.fn() },
}));

vi.mock('../core/exec.js', () => {
  const execSafe = vi.fn();
  // execGit is used by deploy; forward to execSafe so existing mock sequences work.
  const execGit = vi.fn((args: string[], opts: { cwd: string; timeout?: number }) =>
    execSafe('git', args, opts),
  );
  return { execSafe, execGit };
});

vi.mock('../core/git.js', () => ({
  getProjectRoot: vi.fn(),
}));

vi.mock('../core/boot-refresh.js', () => ({
  recordBuiltCommit: vi.fn(),
}));

vi.mock('../core/deploy-preflight.js', () => ({
  preflightDeploy: vi.fn(),
  formatPreflightFailures: vi.fn().mockReturnValue([]),
}));

import { existsSync } from 'node:fs';
import { deployCommand } from './deploy';
import { load, save, findApp } from '../core/registry';
import { composeBuildResult } from '../core/docker';
import { startService, restartService, getServiceStatus } from '../core/systemd';
import { warn } from '../ui/output';
import { addCommand } from './add';
import { execSafe, execGit } from '../core/exec';
import { getProjectRoot } from '../core/git';
import { recordBuiltCommit } from '../core/boot-refresh';
import { preflightDeploy, formatPreflightFailures } from '../core/deploy-preflight';

const mockExistsSync = vi.mocked(existsSync);
const mockLoad = vi.mocked(load);
const mockFindApp = vi.mocked(findApp);
const mockComposeBuild = vi.mocked(composeBuildResult);
const mockWarn = vi.mocked(warn);
const mockStartService = vi.mocked(startService);
const mockRestartService = vi.mocked(restartService);
const mockGetServiceStatus = vi.mocked(getServiceStatus);
const mockAddCommandRun = vi.mocked(addCommand.run);
const mockExecSafe = vi.mocked(execSafe);
const mockExecGit = vi.mocked(execGit);
const mockGetProjectRoot = vi.mocked(getProjectRoot);
const mockRecordBuiltCommit = vi.mocked(recordBuiltCommit);
const mockPreflightDeploy = vi.mocked(preflightDeploy);
const mockFormatPreflightFailures = vi.mocked(formatPreflightFailures);

function makeApp(overrides = {}) {
  return {
    name: 'myapp',
    displayName: 'My App',
    composePath: '/apps/myapp',
    composeFile: null,
    serviceName: 'myapp',
    domains: [],
    port: null,
    usesSharedDb: false,
    type: 'service',
    containers: ['myapp'],
    dependsOnDatabases: false,
    registeredAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRegistry(apps = [makeApp()]) {
  return {
    version: 1,
    apps,
    infrastructure: {
      databases: { serviceName: 'docker-databases', composePath: '/db' },
      nginx: { configPath: '/etc/nginx' },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockExistsSync.mockReturnValue(true);
  mockLoad.mockReturnValue(makeRegistry());
  mockComposeBuild.mockReturnValue({ ok: true });
  mockStartService.mockReturnValue(true);
  mockRestartService.mockReturnValue(true);
  mockGetServiceStatus.mockReturnValue({ state: 'inactive', active: false });
  mockAddCommandRun.mockResolvedValue({ ok: true, summary: 'registered', data: null });
  mockGetProjectRoot.mockReturnValue('/apps/myapp');
  mockExecSafe.mockReturnValue({ ok: true, stdout: 'abc1234', stderr: '', exitCode: 0 });
  mockRecordBuiltCommit.mockReturnValue(undefined);
  // clearAllMocks keeps implementations but wipes return-value queues — re-prime
  // the preflight to pass so only the preflight-specific tests make it fail.
  mockPreflightDeploy.mockReturnValue({ ok: true, failures: [] });
  mockFormatPreflightFailures.mockReturnValue([]);
});

describe('deployCommand — argument validation', () => {
  it('exits when no app-dir given', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(deployCommand([])).rejects.toThrow('exit');
    exitSpy.mockRestore();
  });

  it('throws when the argument is neither a registered app nor a directory', async () => {
    mockExistsSync.mockReturnValue(false);
    mockFindApp.mockReturnValue(undefined);
    await expect(deployCommand(['/nonexistent'])).rejects.toThrow(/No registered app named/);
  });
});

describe('deployCommand — app not registered', () => {
  it('calls addCommand if app not in registry', async () => {
    mockLoad
      .mockReturnValueOnce(makeRegistry([]))
      .mockReturnValueOnce(makeRegistry([makeApp()]));
    await deployCommand(['/apps/myapp', '-y']);
    expect(mockAddCommandRun).toHaveBeenCalled();
  });

  it('throws if the app is still not in the registry after add runs', async () => {
    // deploy re-reads the registry rather than trusting add's result; if the
    // app is absent on the re-read it fails loud regardless of add's outcome.
    mockLoad.mockReturnValue(makeRegistry([]));
    mockAddCommandRun.mockResolvedValue({ ok: true, summary: 'registered', data: null });
    await expect(deployCommand(['/apps/myapp', '-y'])).rejects.toThrow('Failed to register app');
  });
});

describe('deployCommand — dry run', () => {
  it('skips build and service in dry run', async () => {
    await deployCommand(['/apps/myapp', '--dry-run', '-y']);
    expect(mockComposeBuild).not.toHaveBeenCalled();
    expect(mockStartService).not.toHaveBeenCalled();
    expect(mockRestartService).not.toHaveBeenCalled();
  });
});

describe('deployCommand — build and start', () => {
  it('exits when build fails', async () => {
    mockComposeBuild.mockReturnValue({ ok: false, error: 'build broke' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(deployCommand(['/apps/myapp', '-y'])).rejects.toThrow('exit');
    exitSpy.mockRestore();
  });

  it('starts service when not active', async () => {
    mockGetServiceStatus.mockReturnValue({ state: 'inactive', active: false });
    await deployCommand(['/apps/myapp', '-y']);
    expect(mockStartService).toHaveBeenCalledWith('myapp');
  });

  it('restarts service when already active', async () => {
    mockGetServiceStatus.mockReturnValue({ state: 'active', active: true });
    await deployCommand(['/apps/myapp', '-y']);
    expect(mockRestartService).toHaveBeenCalledWith('myapp');
  });

  it('exits when service start fails', async () => {
    mockStartService.mockReturnValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(deployCommand(['/apps/myapp', '-y'])).rejects.toThrow('exit');
    exitSpy.mockRestore();
  });

  it('warns and still deploys when the build did not refresh the base image', async () => {
    mockComposeBuild.mockReturnValue({ ok: true, warning: 'Base image not refreshed: the registry is unreachable.' });
    await deployCommand(['/apps/myapp', '-y']);
    expect(mockWarn).toHaveBeenCalledWith('Base image not refreshed: the registry is unreachable.');
    expect(mockStartService).toHaveBeenCalledWith('myapp');
  });

  it('does not warn when the build refreshed the base image', async () => {
    await deployCommand(['/apps/myapp', '-y']);
    expect(mockWarn).not.toHaveBeenCalled();
  });
});

describe('deployCommand — security', () => {
  it('rejects a path traversal argument that is neither an app nor a directory', async () => {
    mockExistsSync.mockReturnValue(false);
    mockFindApp.mockReturnValue(undefined);
    await expect(deployCommand(['../../etc/cron.d/evil'])).rejects.toThrow(/No registered app named/);
  });
});

describe('deployCommand — by app name', () => {
  it('resolves a registered app name when the argument is not a path', async () => {
    // a name (not an existing path) is resolved against the registry, using that
    // exact app's compose file and service so apps sharing a directory are
    // unambiguous.
    mockExistsSync.mockReturnValue(false);
    mockFindApp.mockReturnValue(
      makeApp({ name: 'web', serviceName: 'web-svc', composeFile: 'docker-compose.web.yml' })
    );
    mockGetServiceStatus.mockReturnValue({ state: 'active', active: true });

    await deployCommand(['web', '-y']);

    expect(mockFindApp).toHaveBeenCalledWith(expect.anything(), 'web');
    expect(mockComposeBuild).toHaveBeenCalledWith('/apps/myapp', 'docker-compose.web.yml', 'web');
    expect(mockRestartService).toHaveBeenCalledWith('web-svc');
    expect(mockAddCommandRun).not.toHaveBeenCalled();
  });

  it('does not auto-register an unknown app name', async () => {
    mockExistsSync.mockReturnValue(false);
    mockFindApp.mockReturnValue(undefined);
    await expect(deployCommand(['ghost'])).rejects.toThrow(/No registered app named 'ghost'/);
    expect(mockAddCommandRun).not.toHaveBeenCalled();
  });

  it('prefers an exact name match even when the argument is also a directory', async () => {
    // regression: `fleet deploy we-teach-academy` run from the checkout's
    // parent dir resolved as a path and picked the first app sharing that
    // composePath (the staging entry) instead of the app actually named.
    const prod = makeApp({
      name: 'web',
      serviceName: 'web-svc',
      composeFile: null,
      registeredAt: '2026-01-02T00:00:00.000Z',
    });
    const staging = makeApp({
      name: 'web-staging',
      serviceName: 'web-staging-svc',
      composeFile: 'docker-compose.staging.yml',
    });
    mockExistsSync.mockReturnValue(true);
    mockLoad.mockReturnValue(makeRegistry([staging, prod]));
    mockFindApp.mockReturnValue(prod);
    mockGetServiceStatus.mockReturnValue({ state: 'active', active: true });

    await deployCommand(['web', '-y']);

    expect(mockComposeBuild).toHaveBeenCalledWith('/apps/myapp', null, 'web');
    expect(mockRestartService).toHaveBeenCalledWith('web-svc');
    expect(mockAddCommandRun).not.toHaveBeenCalled();
  });
});

describe('deployCommand — ambiguous path', () => {
  it('refuses a directory argument that several apps are registered under', async () => {
    const staging = makeApp({
      name: 'web-staging',
      serviceName: 'web-staging-svc',
      composeFile: 'docker-compose.staging.yml',
    });
    const prod = makeApp({ name: 'web', serviceName: 'web-svc' });
    mockExistsSync.mockReturnValue(true);
    mockLoad.mockReturnValue(makeRegistry([staging, prod]));
    mockFindApp.mockReturnValue(undefined);

    await expect(deployCommand(['/apps/myapp', '-y'])).rejects.toThrow(
      /Multiple apps are registered under \/apps\/myapp: web-staging, web/
    );
    expect(mockComposeBuild).not.toHaveBeenCalled();
    expect(mockAddCommandRun).not.toHaveBeenCalled();
  });

  it('still deploys by path when exactly one app matches', async () => {
    mockExistsSync.mockReturnValue(true);
    mockFindApp.mockReturnValue(undefined);

    await deployCommand(['/apps/myapp', '-y']);

    expect(mockComposeBuild).toHaveBeenCalledWith('/apps/myapp', null, 'myapp');
    expect(mockAddCommandRun).not.toHaveBeenCalled();
  });
});

describe('deployCommand — onboarding preflight', () => {
  it('blocks the deploy (no build, no start) when the preflight fails', async () => {
    mockPreflightDeploy.mockReturnValue({
      ok: false,
      failures: [{
        id: 'unit', title: 'Systemd unit', status: 'missing', blocking: true,
        detail: 'myapp.service does not exist',
        fix: { runner: 'mcp', command: 'fleet_service_install { app: "myapp" }' },
      }],
    });
    mockFormatPreflightFailures.mockReturnValue(['  [unit] myapp.service does not exist']);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(deployCommand(['/apps/myapp', '-y'])).rejects.toThrow('exit');

    expect(mockComposeBuild).not.toHaveBeenCalled();
    expect(mockStartService).not.toHaveBeenCalled();
    expect(mockRestartService).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('deploys exactly as before when the preflight passes (no regression)', async () => {
    mockPreflightDeploy.mockReturnValue({ ok: true, failures: [] });

    await deployCommand(['/apps/myapp', '-y']);

    expect(mockPreflightDeploy).toHaveBeenCalledWith(expect.objectContaining({ name: 'myapp' }));
    expect(mockComposeBuild).toHaveBeenCalledWith('/apps/myapp', null, 'myapp');
    expect(mockStartService).toHaveBeenCalledWith('myapp');
  });

  it('does not run the preflight on a dry run', async () => {
    await deployCommand(['/apps/myapp', '--dry-run', '-y']);
    expect(mockPreflightDeploy).not.toHaveBeenCalled();
  });
});

describe('deploy records lastBuiltCommit', () => {
  it('updates registry.lastBuiltCommit after successful build', async () => {
    mockGetProjectRoot.mockReturnValue('/apps/myapp');
    mockExecSafe.mockReturnValue({ ok: true, stdout: 'new-sha\n', stderr: '', exitCode: 0 });

    await deployCommand(['/apps/myapp', '-y']);

    expect(mockGetProjectRoot).toHaveBeenCalledWith('/apps/myapp');
    expect(mockExecGit).toHaveBeenCalledWith(['rev-parse', 'HEAD'], {
      cwd: '/apps/myapp',
      timeout: 10_000,
    });
    expect(mockRecordBuiltCommit).toHaveBeenCalledWith('myapp', 'new-sha');
  });

  it('does not record when build fails', async () => {
    mockComposeBuild.mockReturnValue({ ok: false, error: 'build broke' });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(deployCommand(['/apps/myapp', '-y'])).rejects.toThrow('exit');
    expect(mockRecordBuiltCommit).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('continues deploy even if rev-parse fails', async () => {
    mockExecSafe.mockReturnValue({ ok: false, stdout: '', stderr: 'not a git repo', exitCode: 128 });

    await deployCommand(['/apps/myapp', '-y']);

    expect(mockRecordBuiltCommit).not.toHaveBeenCalled();
    expect(mockStartService).toHaveBeenCalledWith('myapp');
  });
});
