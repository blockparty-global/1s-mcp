/**
 * Tool-count parity test.
 *
 * Every file in tool-count-sites.json that states a tool count (in any
 * grouping prose chooses to present) is asserted equal to the number
 * actualToolCounts() derives from TOOL_META's row count / api-mcp's
 * registered tools. A regex that no longer matches its file fails loudly
 * (a stale manifest is a bug, not a skip) — playbook §7 lesson 27.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actualToolCounts } from './tool-count-actual.js';
import { createMcpServer, expectedToolCount } from './create-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'tool-count-sites.json');

interface Site {
  path: string;
  category: string;
  regex: string;
}

const manifest: Site[] = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

describe('hosted registration counts', () => {
  it('registers four fewer tools and matches both predicted counts', async () => {
    const local = createMcpServer();
    const hosted = createMcpServer({ transport: 'http' });
    try {
      expect(local.toolCount - hosted.toolCount).toBe(4);
      expect(local.toolCount).toBe(expectedToolCount('stdio'));
      expect(hosted.toolCount).toBe(expectedToolCount('http'));
      const localNames = Object.keys((local.server as unknown as { _registeredTools: object })._registeredTools);
      const hostedNames = Object.keys((hosted.server as unknown as { _registeredTools: object })._registeredTools);
      expect(localNames.length).toBe(local.toolCount);
      expect(hostedNames.length).toBe(hosted.toolCount);
      for (const name of ['1s_payment_mode', '1s_refund', '1s_setup_check', '1s_batch_config']) {
        expect(localNames).toContain(name);
        expect(hostedNames).not.toContain(name);
      }
    } finally {
      local.analytics.stop();
      hosted.analytics.stop();
      await Promise.all([local.server.close(), hosted.server.close()]);
    }
  });
});

describe('tool-count-sites.json manifest is well-formed', () => {
  it('is non-empty', () => {
    expect(manifest.length).toBeGreaterThan(0);
  });

  it('every manifest file exists', () => {
    for (const site of manifest) {
      expect(() => readFileSync(path.join(REPO_ROOT, site.path), 'utf8'), `${site.path} does not exist`).not.toThrow();
    }
  });
});

describe('every count-bearing site agrees with TOOL_META / api-mcp', () => {
  const counts = actualToolCounts();
  const actualByCategory: Record<string, number> = {
    total: counts.total,
    totalHttp: counts.totalHttp,
    live: counts.live,
    chainUtils: counts.chainUtils,
    payments: counts.payments,
    deepstate: counts.deepstate,
    standard: counts.standard,
    docs: counts.docs,
    setup: counts.setup,
    'live-chain-utils': counts.live + counts.chainUtils,
  };

  const fileCache = new Map<string, string>();
  const contentsOf = (p: string): string => {
    if (!fileCache.has(p)) fileCache.set(p, readFileSync(path.join(REPO_ROOT, p), 'utf8'));
    return fileCache.get(p)!;
  };

  it('every manifest regex matches its file', () => {
    for (const site of manifest) {
      const m = contentsOf(site.path).match(new RegExp(site.regex));
      expect(m, `${site.path}: /${site.regex}/ did not match`).not.toBeNull();
      expect(m![1], `${site.path}: /${site.regex}/ captured no group`).toBeDefined();
    }
  });

  it('every site equals the actual count for its category', () => {
    for (const site of manifest) {
      const m = contentsOf(site.path).match(new RegExp(site.regex))!;
      const value = Number(m[1]);
      const actual = actualByCategory[site.category];
      expect(actual, `manifest references unknown category "${site.category}"`).toBeDefined();
      expect(
        value,
        `${site.path} states ${value} "${site.category}" (via /${site.regex}/) but the generated count is ${actual}`,
      ).toBe(actual);
    }
  });
});
