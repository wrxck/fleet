import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../exec.js', () => ({ execSafe: vi.fn() }));

import { execSafe } from '../exec';
import type { ExecResult } from '../exec';

import { prune, snapshot } from './repo';

const mockExec = vi.mocked(execSafe);

const LOCKED =
  'unable to create lock in backend: repository is already locked exclusively by PID 2859442 on ubuntu by root (UID 0, GID 0)';

interface FakeRepo {
  lock: 'none' | 'stale' | 'live';
  forgetNeedsMs: number;
  commands: string[][];
}

function result(ok: boolean, out: { stdout?: string; stderr?: string } = {}): ExecResult {
  return { stdout: out.stdout ?? '', stderr: out.stderr ?? '', exitCode: ok ? 0 : 1, ok };
}

// stands in for the restic binary, so the lock state behaves as it does in a real repository
function fakeRestic(repo: FakeRepo): void {
  mockExec.mockImplementation((_cmd, args, opts) => {
    const command = args.slice(2);
    const [sub] = command;
    repo.commands.push(command);
    if (sub === 'unlock') {
      if (command.includes('--remove-all') || repo.lock === 'stale') repo.lock = 'none';
      return result(true);
    }
    if (repo.lock !== 'none') return result(false, { stderr: LOCKED });
    if (sub === 'forget' && (opts?.timeout ?? 0) < repo.forgetNeedsMs) {
      repo.lock = 'stale';
      return result(false, { stderr: 'spawnSync restic ETIMEDOUT' });
    }
    if (sub === 'backup') {
      const summary = { message_type: 'summary', snapshot_id: '19a1e898c0ffee', data_added: 2048 };
      return result(true, { stdout: JSON.stringify(summary) });
    }
    return result(true);
  });
}

describe('backup/repo locks', () => {
  const originalBase = process.env.FLEET_BACKUP_BASE_URL;
  let repo: FakeRepo;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FLEET_BACKUP_BASE_URL = '/nonexistent/fleet-test-repos';
    repo = { lock: 'none', forgetNeedsMs: 1_000, commands: [] };
    fakeRestic(repo);
  });

  afterEach(() => {
    if (originalBase === undefined) delete process.env.FLEET_BACKUP_BASE_URL;
    else process.env.FLEET_BACKUP_BASE_URL = originalBase;
  });

  it('applies retention when a killed run left its lock in the repository', () => {
    repo.lock = 'stale';
    prune('lock-test', { daily: 7 });
    expect(repo.commands.at(-1)).toEqual(['forget', '--prune', '--keep-daily', '7']);
  });

  it('takes a snapshot when a killed run left its lock in the repository', () => {
    repo.lock = 'stale';
    const snap = snapshot('lock-test', { paths: ['/srv/data'] });
    expect(snap.shortId).toBe('19a1e898');
  });

  it('does not break the lock of a live process', () => {
    repo.lock = 'live';
    expect(() => prune('lock-test', { daily: 7 })).toThrow(/already locked exclusively by PID 2859442/);
  });

  it('lets restic forget run for 20 minutes', () => {
    repo.forgetNeedsMs = 20 * 60_000;
    expect(() => prune('lock-test', { daily: 7 })).not.toThrow();
  });
});
