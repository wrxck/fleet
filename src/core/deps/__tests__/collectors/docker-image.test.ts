import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type { AppEntry } from '../../../registry';
import { defaultConfig } from '../../config';
import { DockerImageCollector } from '../../collectors/docker-image';

let tmpDir: string;

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function makeApp(composePath: string): AppEntry {
  return {
    name: 'test-app', displayName: 'Test App', composePath,
    composeFile: null, serviceName: 'test-app', domains: [], port: 3000,
    usesSharedDb: false, type: 'service', containers: ['test-app'],
    dependsOnDatabases: false, registeredAt: '2026-01-01T00:00:00Z',
  };
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'fleet-docker-image-test-'));
  vi.clearAllMocks();
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('DockerImageCollector', () => {
  const collector = new DockerImageCollector(defaultConfig().severityOverrides);

  describe('detect', () => {
    it('returns true when Dockerfile exists', () => {
      writeFileSync(join(tmpDir, 'Dockerfile'), 'FROM node:18');
      expect(collector.detect(tmpDir)).toBe(true);
    });

    it('returns true when docker-compose.yml exists', () => {
      writeFileSync(join(tmpDir, 'docker-compose.yml'), 'services:');
      expect(collector.detect(tmpDir)).toBe(true);
    });

    it('returns false when neither exists', () => {
      expect(collector.detect(tmpDir)).toBe(false);
    });
  });

  describe('parseDockerfile', () => {
    it('extracts FROM lines', () => {
      const content = 'FROM node:18-alpine AS builder\nRUN npm install\nFROM node:18-alpine\nCOPY . .';
      const images = collector.parseDockerfile(content);
      expect(images).toEqual([
        { image: 'node', tag: '18-alpine' },
        { image: 'node', tag: '18-alpine' },
      ]);
    });

    it('handles images without tags', () => {
      const images = collector.parseDockerfile('FROM ubuntu\nRUN apt-get update');
      expect(images).toEqual([{ image: 'ubuntu', tag: 'latest' }]);
    });

    it('handles namespaced images', () => {
      const images = collector.parseDockerfile('FROM ghcr.io/owner/image:v1.2.3');
      expect(images).toEqual([{ image: 'ghcr.io/owner/image', tag: 'v1.2.3' }]);
    });
  });

  describe('parseComposeImages', () => {
    it('extracts image: directives', () => {
      const content = `
services:
  web:
    image: nginx:1.25
  db:
    image: postgres:16-alpine
`;
      const images = collector.parseComposeImages(content);
      expect(images).toContainEqual({ image: 'nginx', tag: '1.25' });
      expect(images).toContainEqual({ image: 'postgres', tag: '16-alpine' });
    });
  });

  describe('collect', () => {
    it('returns findings for outdated images', async () => {
      writeFileSync(join(tmpDir, 'Dockerfile'), 'FROM node:18.0.0-alpine');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          results: [
            { name: '22.0.0-alpine' },
            { name: '20.0.0-alpine' },
            { name: '18.0.0-alpine' },
          ],
        }),
      });

      const findings = await collector.collect(makeApp(tmpDir));
      expect(findings).toHaveLength(1);
      expect(findings[0].source).toBe('docker-image');
      expect(findings[0].category).toBe('image-update');
    });

    it('skips non-semver tags', async () => {
      writeFileSync(join(tmpDir, 'Dockerfile'), 'FROM node:alpine');

      const findings = await collector.collect(makeApp(tmpDir));
      expect(findings).toHaveLength(0);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('collect, choice of the proposed tag', () => {
    function hubTags(names: string[]) {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ results: names.map(name => ({ name })) }),
      });
    }

    async function proposalFor(from: string, tags: string[]): Promise<string | undefined> {
      writeFileSync(join(tmpDir, 'Dockerfile'), `FROM ${from}`);
      hubTags(tags);
      const findings = await collector.collect(makeApp(tmpDir));
      expect(findings.length).toBeLessThanOrEqual(1);
      return findings[0]?.latestVersion;
    }

    // tag names as docker hub listed them for node, where a prerelease has no plain -slim tag
    const NODE_SLIM_TAGS = [
      '27.0.0-alpha.0.4.0-trixie-slim', '27.0.0-alpha.0.4.0-bookworm-slim',
      '26.15.1-trixie-slim', '26.15.1-slim', '26.15.1-bookworm-slim',
      '26.15-trixie-slim', '26.15-slim', '26.15-bookworm-slim',
      '26-trixie-slim', '26-slim', '26-bookworm-slim',
      '24.24.0-trixie-slim', '24.24.0-slim', '24.24.0-bookworm-slim',
    ];
    const NODE_PLAIN_TAGS = [
      'latest', 'current', '27.0.0-alpha.0.4.0-trixie', '27.0.0-alpha.0.4.0-bookworm',
      '26.15.1-trixie', '26.15.1-bookworm', '26.15.1', '26.15-trixie', '26.15', '26',
      '24.24.0-trixie', '24.24.0-bookworm', '24.24.0', 'trixie-slim', 'slim',
    ];

    const PRERELEASE_MARKERS = [
      '-alpha', '-alpha1', '-alpha.1', '-alpha.0.4.0',
      '-beta', '-beta2', '-beta.2',
      '-rc', '-rc1', '-rc.1',
      '-nightly', '-nightly20261201',
      '-canary', '-canary.3',
      '-next', '-next.4',
      '-dev', '-dev.5',
    ];

    it('proposes nothing for the newest stable -slim tag when only a prerelease is newer', async () => {
      expect(await proposalFor('node:26.15.1-slim', NODE_SLIM_TAGS)).toBeUndefined();
    });

    it('proposes nothing for the newest stable plain tag when only a prerelease is newer', async () => {
      expect(await proposalFor('node:26.15.1', NODE_PLAIN_TAGS)).toBeUndefined();
    });

    it.each(PRERELEASE_MARKERS)('does not propose a %s tag for a stable tag with a variant', async (marker) => {
      expect(await proposalFor('node:26.15.1-slim', [`27.0.0${marker}-slim`, '26.15.1-slim'])).toBeUndefined();
    });

    it.each(PRERELEASE_MARKERS)('does not propose a %s tag for a stable plain tag', async (marker) => {
      expect(await proposalFor('node:26.15.1', [`27.0.0${marker}`, '26.15.1'])).toBeUndefined();
    });

    it('does not propose a prerelease for a stable tag that starts with v', async () => {
      expect(await proposalFor('traefik:v3.1.0', ['v3.3.0-rc1', 'v3.2.0', 'v3.1.0'])).toBe('v3.2.0');
    });

    it('proposes the newest stable tag of the same variant, and skips a newer prerelease', async () => {
      const tags = [
        '28.0.0-alpha.0.1.0-trixie-slim', '28.0.0-alpha.0.1.0-bookworm-slim',
        '27.1.0-trixie-slim', '27.1.0-bookworm-slim', '27.1.0-slim',
        '27.1.0-alpine', '27.1.0-bookworm', '27.1.0',
        '26.15.1-slim',
      ];
      expect(await proposalFor('node:26.15.1-slim', tags)).toBe('27.1.0-slim');
    });

    it('proposes a plain tag for a plain tag, not a variant of the newer version', async () => {
      const tags = ['27.1.0-trixie', '27.1.0-slim', '27.1.0-alpine', '27.1.0', '26.15.1'];
      expect(await proposalFor('node:26.15.1', tags)).toBe('27.1.0');
    });

    it('keeps the -alpine variant, not the plain tag and not a pinned alpine release', async () => {
      const tags = ['27.1.0', '27.1.0-slim', '27.1.0-alpine3.23', '27.1.0-alpine', '26.15.1-alpine'];
      expect(await proposalFor('node:26.15.1-alpine', tags)).toBe('27.1.0-alpine');
    });

    it('proposes nothing when the newer version has no tag of the same variant', async () => {
      const tags = ['27.1.0', '27.1.0-alpine', '27.1.0-bookworm', '27.1.0-bookworm-slim', '26.15.1-slim'];
      expect(await proposalFor('node:26.15.1-slim', tags)).toBeUndefined();
    });
  });
});
