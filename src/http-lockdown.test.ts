import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * Guards for the hosted HTTP server, which is anonymous and multi-tenant
 * (hardening after the 2026-12-14 probes of the production MCP):
 *
 *  - the operational tools (1s_setup_check, 1s_batch_config) are not served,
 *    because 1s_batch_config writes a config file shared by every caller;
 *  - POST /mcp is rate limited per client IP, and a spoofed X-Forwarded-For
 *    cannot buy a fresh bucket unless TRUSTED_PROXY is set.
 *
 * Runs the built dist/cli.js as a real subprocess, like http-transport.test.ts.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'dist/cli.js');
const LIMIT = 5;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function post(port: number, body: object, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
}

let server: ChildProcess;
let port: number;

beforeAll(async () => {
  if (!existsSync(cli)) throw new Error(`dist/cli.js not found at ${cli} — run "npm run build:tsc" first`);
  port = await freePort();
  const env = { ...process.env, PORT: String(port), ONESOURCE_ANALYTICS: 'false', MCP_RATE_LIMIT_PER_MIN: String(LIMIT) };
  delete env.ONESOURCE_API_KEY;
  delete env.X402_PRIVATE_KEY;
  delete env.MPP_PRIVATE_KEY;
  delete env.VALKEY_URL;
  delete env.TRUSTED_PROXY;
  server = spawn(process.execPath, [cli, '--http'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  server.stderr?.on('data', (c: Buffer) => { stderr += c.toString(); });
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error(`server exited ${server.exitCode}:\n${stderr}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}, 40_000);

afterAll(() => {
  server?.kill();
});

describe('hosted HTTP server lockdown', () => {
  // First test uses 1 of the LIMIT requests; the limiter test below accounts for it.
  it('does not serve the operational tools to anonymous callers', async () => {
    const res = await post(port, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(200);
    const text = await res.text();
    const payload = JSON.parse(text.slice(text.indexOf('data: ') + 'data: '.length).trim());
    const names: string[] = payload.result.tools.map((t: { name: string }) => t.name);
    expect(names).not.toContain('1s_batch_config');
    expect(names).not.toContain('1s_setup_check');
    expect(names).toContain('1s_report_bug');
  });

  it('refuses to call 1s_batch_config even when asked by name', async () => {
    const res = await post(port, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: '1s_batch_config', arguments: { reset: true } },
    });
    const text = await res.text();
    expect(text).toMatch(/not found|unknown|disabled|Method not found|isError/i);
    expect(text).not.toMatch(/restore|defaults restored|persisted/i);
  });

  it('rate limits POST /mcp per IP and ignores a spoofed X-Forwarded-For', async () => {
    // Two requests used so far; spend the rest, each with a different spoofed address.
    const statuses: number[] = [];
    for (let i = 0; i < LIMIT + 2; i++) {
      const res = await post(port, { jsonrpc: '2.0', id: 10 + i, method: 'tools/list' }, { 'X-Forwarded-For': `203.0.113.${i + 1}` });
      statuses.push(res.status);
      await res.text();
    }
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(2);
    const limited = await post(port, { jsonrpc: '2.0', id: 99, method: 'tools/list' }, { 'X-Forwarded-For': '198.51.100.7' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    await limited.text();
  });

  it('keeps /health available while the MCP route is limited', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
  });

  it('applies the address limit before JSON parsing', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{invalid-json',
    });
    expect(res.status).toBe(429);
    await res.text();
  });

  it('uses the rightmost forwarded address only with a trusted proxy', async () => {
    const proxyPort = await freePort();
    const env = {
      ...process.env, PORT: String(proxyPort), ONESOURCE_ANALYTICS: 'false',
      MCP_RATE_LIMIT_PER_MIN: '2', TRUSTED_PROXY: 'true',
    };
    delete env.ONESOURCE_API_KEY;
    delete env.X402_PRIVATE_KEY;
    delete env.MPP_PRIVATE_KEY;
    delete env.VALKEY_URL;
    const child = spawn(process.execPath, [cli, '--http'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      const deadline = Date.now() + 4_000;
      for (;;) {
        try {
          if ((await fetch(`http://127.0.0.1:${proxyPort}/health`)).ok) break;
        } catch {}
        if (Date.now() >= deadline) throw new Error('Trusted-proxy fixture did not start');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
      for (const prefix of ['203.0.113.1', '203.0.113.2']) {
        const response = await post(proxyPort, body, { 'X-Forwarded-For': `${prefix}, 198.51.100.1` });
        expect(response.status).toBe(200);
        await response.text();
      }
      const limited = await post(proxyPort, body, { 'X-Forwarded-For': '203.0.113.3, 198.51.100.1' });
      expect(limited.status).toBe(429);
      await limited.text();
      const separate = await post(proxyPort, body, { 'X-Forwarded-For': '203.0.113.3, 198.51.100.2' });
      expect(separate.status).toBe(200);
      await separate.text();
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.exitCode === null ? child.once('exit', () => resolve()) : resolve());
    }
  }, 6_000);
});
