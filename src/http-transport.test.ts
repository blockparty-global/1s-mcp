import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createCipheriv, createHash, createHmac } from 'node:crypto';
import { createServer as createHttpServer, Agent, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * End-to-end guard for the HTTP transport.
 *
 * This exists because of todo 036: for five weeks the hosted server answered
 * `Parse error: Invalid JSON` to every POST while `GET /health` stayed green, and
 * nothing in the suite or in CI ever completed a handshake. A test that only pokes
 * /health would have shipped that regression too, so this one POSTs.
 *
 * It drives the built `dist/cli.js` as a real subprocess rather than importing the
 * handler, because the bug lived in how the Node request stream was consumed — a
 * detail only a real socket reproduces.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'dist/cli.js');

/** Ask the OS for a free port so parallel runs don't collide. */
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

async function post(port: number, body: string, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body,
  });
}

/**
 * Build a syntactically valid JSON-RPC document of an exact byte length by sizing
 * a padding string. Used to probe the 64KB cap on both sides of the boundary.
 */
function bodyOfExactly(bytes: number): string {
  const shell = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: '' } });
  const pad = 'x'.repeat(bytes - shell.length);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad } });
  if (body.length !== bytes) throw new Error(`wanted ${bytes} bytes, built ${body.length}`);
  return body;
}

let server: ChildProcess;
let port: number;
let fixtureDirectory: string;
let preload: string;
let fixtureEnv: NodeJS.ProcessEnv;
const gatewayRequests: { authorization: string | undefined; body: Record<string, unknown> }[] = [];
const apiRequests: { closed: boolean; release: () => void }[] = [];
const apiTelemetry: { tool: string; success: boolean; error_category?: string }[] = [];
const apiUpstream = createHttpServer((_req, res) => {
  const state = { closed: false, release: () => res.end('{"data":{"chain_id":1}}') };
  res.once('close', () => { state.closed = true; });
  apiRequests.push(state);
});
const observations: { id?: number; timeout?: number; url?: string; event: string; localPort?: number; at?: number }[] = [];
const gateway = createHttpServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk.toString();
  const body = JSON.parse(raw) as Record<string, unknown>;
  gatewayRequests.push({ authorization: req.headers.authorization, body });
  if (body.description === 'A test report delayed by eleven seconds.') await new Promise((resolve) => setTimeout(resolve, 11_000));
  if (body.description === 'A test report delayed by three seconds.') await new Promise((resolve) => setTimeout(resolve, 3_000));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'received' }));
});
const fixtureSecret = '12'.repeat(32);

function fixtureJwt(apiKey: string): string {
  const secret = Buffer.from(fixtureSecret, 'hex');
  const iv = Buffer.alloc(12, 1);
  const cipher = createCipheriv('aes-256-gcm', createHmac('sha256', secret).update('aes-encrypt').digest(), iv);
  const encrypted = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
  const encryptedApiKey = [iv, encrypted, cipher.getAuthTag()].map((part) => part.toString('base64url')).join('.');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ apiKey: encryptedApiKey, sub: createHash('sha256').update(apiKey).digest('hex'), exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
  const signature = createHmac('sha256', createHmac('sha256', secret).update('jwt-sign').digest()).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function reportMessage(id: number, description = 'A valid report from the HTTP caller.') {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name: '1s_report_bug', arguments: { description } } };
}

function rpcPayload(text: string) {
  return JSON.parse(text.slice(text.indexOf('data: ') + 'data: '.length).trim());
}

async function postWithAgent(agent: Agent, body: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'X-Api-Key': 'timeout-caller-key' } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve(text));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

beforeAll(async () => {
  if (!existsSync(cli)) {
    throw new Error(`dist/cli.js not found at ${cli} — run "npm run build:tsc" first`);
  }
  port = await freePort();
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => apiUpstream.listen(0, '127.0.0.1', resolve));
  fixtureDirectory = mkdtempSync(join(tmpdir(), 'onesource-report-http-'));
  preload = join(fixtureDirectory, 'fixture.mjs');
  const transportModule = new URL('../node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js', import.meta.url).href;
  writeFileSync(preload, `
import { StreamableHTTPServerTransport } from ${JSON.stringify(transportModule)};
import { createAnalytics } from ${JSON.stringify(new URL('../dist/analytics.js', import.meta.url).href)};
import { register } from 'node:module';
if (process.env.REPORT_TEST_PAYMENT_METHOD) {
  const replacement = 'export function setupPayments(){return {enabled:true,authMethod:' + JSON.stringify(process.env.REPORT_TEST_PAYMENT_METHOD) + ',fetch:globalThis.fetch};} export async function closePaymentSession(){}';
  const replacementUrl = 'data:text/javascript,' + encodeURIComponent(replacement);
  const loader = 'export async function resolve(specifier,context,nextResolve){if(specifier === "@one-source/api-mcp/payment" && context.parentURL?.endsWith("/dist/cli.js")) return {url:' + JSON.stringify(replacementUrl) + ',shortCircuit:true};return nextResolve(specifier,context);}';
  register('data:text/javascript,' + encodeURIComponent(loader), import.meta.url);
}
const observe = (data) => process.stderr.write('test-observation:' + JSON.stringify(data) + '\\n');
Object.getPrototypeOf(createAnalytics()).trackTool = (event) => observe({ event: 'api-telemetry', ...event });
const originalHandleRequest = StreamableHTTPServerTransport.prototype.handleRequest;
StreamableHTTPServerTransport.prototype.handleRequest = function(req, res, body) {
  observe({ event: 'request', id: body?.id, timeout: req.socket.timeout, localPort: req.socket.remotePort, at: Date.now() });
  const originalEnd = res.end;
  res.end = function(...args) {
    observe({ event: 'end', id: body?.id, timeout: req.socket.timeout, at: Date.now() });
    return originalEnd.apply(this, args);
  };
  res.once('finish', () => setImmediate(() => observe({ event: 'finish', id: body?.id, timeout: req.socket.timeout, at: Date.now() })));
  res.once('socket', () => setImmediate(() => observe({ event: 'assigned', id: body?.id, timeout: req.socket.timeout })));
  if (body?.method === 'tools/list' && body?.params?.testProcessingMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(originalHandleRequest.call(this, req, res, body)), body.params.testProcessingMs);
      res.once('close', () => { clearTimeout(timer); observe({ event: 'cancelled', id: body.id, at: Date.now() }); resolve(); });
    });
  }
  return originalHandleRequest.call(this, req, res, body);
};
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  if (String(url).startsWith('https://registry.npmjs.org/')) return Promise.resolve(new Response('{"version":"5.25.1"}'));
  if (String(url) === 'https://api.onesource.io/api/bugs' || String(url) === 'https://untrusted.invalid/bugs') {
    observe({ event: 'fetch', url: String(url) });
    return originalFetch(${JSON.stringify(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}/api/bugs`)}, options);
  }
  if (String(url).startsWith(${JSON.stringify(`http://127.0.0.1:${(apiUpstream.address() as AddressInfo).port}/api/`)})) return originalFetch(url, options);
  throw new Error('Unexpected network request in HTTP fixture');
};
`);

  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), ONESOURCE_ANALYTICS: 'false', ONESOURCE_API_KEY: 'startup-fallback-key', ONESOURCE_BUG_REPORT_URL: 'https://untrusted.invalid/bugs', ONESOURCE_JWT_SECRET: fixtureSecret, ONESOURCE_BASE_URL: `http://127.0.0.1:${(apiUpstream.address() as AddressInfo).port}` };
  delete env.VALKEY_URL;
  delete env.VALKEY_PASSWORD;
  delete env.NODE_OPTIONS;
  delete env.X402_PRIVATE_KEY;
  delete env.MPP_PRIVATE_KEY;
  fixtureEnv = env;

  server = spawn(process.execPath, ['--import', preload, cli, '--http'], { env, stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  let observationBuffer = '';
  server.stderr?.on('data', (c: Buffer) => {
    stderr += c.toString();
    observationBuffer += c.toString();
    const lines = observationBuffer.split('\n');
    observationBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('test-observation:')) {
        const event = JSON.parse(line.slice('test-observation:'.length));
        observations.push(event);
        if (event.event === 'api-telemetry') apiTelemetry.push(event);
      }
    }
  });

  const deadline = Date.now() + 30_000;
  for (;;) {
    if (server.exitCode !== null) throw new Error(`server exited ${server.exitCode}:\n${stderr}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}, 40_000);

afterAll(async () => {
  server?.kill();
  gateway.closeAllConnections();
  apiUpstream.closeAllConnections();
  await new Promise<void>((resolve) => gateway.close(() => resolve()));
  await new Promise<void>((resolve) => apiUpstream.close(() => resolve()));
  if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
});

describe('HTTP transport', () => {
  it('completes an initialize handshake', async () => {
    const res = await post(port, JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1' },
      },
    }));

    expect(res.status).toBe(200);
    const text = await res.text();

    // Stateless streamable-HTTP answers as an SSE frame: `event: message\ndata: {...}`.
    const payload = JSON.parse(text.slice(text.indexOf('data: ') + 'data: '.length).trim());
    expect(payload.error).toBeUndefined();
    expect(payload.result.serverInfo.name).toBe('onesource');
    expect(payload.result.protocolVersion).toBeTruthy();
  });

  it('lists tools', async () => {
    const res = await post(port, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    expect(res.status).toBe(200);
    const text = await res.text();
    const payload = JSON.parse(text.slice(text.indexOf('data: ') + 'data: '.length).trim());
    expect(payload.result.tools.length).toBeGreaterThan(0);
  });

  it('answers -32700 for a malformed body', async () => {
    const res = await post(port, '{not json');
    expect(res.status).toBe(400);
    expect((await res.json() as { error: { code: number } }).error.code).toBe(-32700);
  });

  it('accepts a body of exactly 64KB', async () => {
    const res = await post(port, bodyOfExactly(65536));
    expect(res.status).not.toBe(413);
  });

  // Declared Content-Length: rejected up front, before a server is built.
  it('rejects a declared body over 64KB with 413', async () => {
    const res = await post(port, bodyOfExactly(65537));
    expect(res.status).toBe(413);
    // The 413 must carry a body — an earlier version destroyed the socket, so the
    // client saw a connection reset instead of an explanation.
    expect((await res.json() as { error: { message: string } }).error.message).toMatch(/too large/);
  });

  // No Content-Length: only the streaming cap can catch this one.
  it('rejects an oversized chunked body with 413', async () => {
    const big = bodyOfExactly(200_000);
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Connection: 'close' },
      // A ReadableStream body makes undici use chunked transfer encoding.
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(big));
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    expect(res.status).toBe(413);
    expect((await res.json() as { error: { message: string } }).error.message).toMatch(/too large/);
  });
});


describe('HTTP report credentials and deadlines', () => {
  it('rejects anonymous reporting even with a startup fallback key', async () => {
    const before = gatewayRequests.length;
    const payload = rpcPayload(await (await post(port, JSON.stringify(reportMessage(101)))).text());
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toContain('Send your OneSource API key in the X-Api-Key header to report bugs.');
    expect(gatewayRequests).toHaveLength(before);
    const docs = rpcPayload(await (await post(port, JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: '1s_search_docs', arguments: { query: 'authentication' } } }))).text());
    expect(docs.result.isError).not.toBe(true);
  });

  it.each([
    [{ 'X-Api-Key': 'header-caller-key' }, 'header-caller-key'],
    [{ Authorization: 'Bearer raw-caller-key' }, 'raw-caller-key'],
    [{ Authorization: `Bearer ${fixtureJwt('jwt-caller-key')}` }, 'jwt-caller-key'],
  ] as const)('forwards only the resolved caller key: %j', async (headers, expectedKey) => {
    const before = gatewayRequests.length;
    const payload = rpcPayload(await (await post(port, JSON.stringify(reportMessage(110)), headers)).text());
    expect(payload.result.isError).not.toBe(true);
    expect(gatewayRequests).toHaveLength(before + 1);
    expect(gatewayRequests.at(-1)?.authorization).toBe(`Bearer ${expectedKey}`);
    expect(observations.filter((entry) => entry.event === 'fetch').at(-1)?.url).toBe('https://api.onesource.io/api/bugs');
  });

  it('keeps an eleven-second report alive and resets a reused connection to ten seconds', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const started = Date.now();
      const report = rpcPayload(await postWithAgent(agent, reportMessage(120, 'A test report delayed by eleven seconds.')));
      expect(report.result.isError).not.toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(11_000);
      const docs = rpcPayload(await postWithAgent(agent, { jsonrpc: '2.0', id: 121, method: 'tools/call', params: { name: '1s_search_docs', arguments: { query: 'authentication' } } }));
      expect(docs.result.isError).not.toBe(true);
      const reportObservation = observations.find((entry) => entry.event === 'request' && entry.id === 120);
      const docsObservation = observations.find((entry) => entry.event === 'request' && entry.id === 121);
      expect(reportObservation?.timeout).toBe(35_000);
      expect(observations.find((entry) => entry.event === 'finish' && entry.id === 120)?.timeout).toBe(10_000);
      expect(docsObservation?.timeout).toBe(10_000);
      expect(docsObservation?.localPort).toBe(reportObservation?.localPort);
    } finally {
      agent.destroy();
    }
  }, 20_000);

  it('gives a report-containing batch the report deadline', async () => {
    const response = await post(port, JSON.stringify([
      { jsonrpc: '2.0', id: 150, method: 'tools/list' },
      reportMessage(151, 'A test report delayed by eleven seconds.'),
    ]), { 'X-Api-Key': 'synthetic-batch-key' });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('Bug report sent to the OneSource team.');
    expect(observations.filter((entry) => entry.event === 'request').at(-1)?.timeout).toBe(35_000);
  }, 15_000);
});


describe('pipelined report deadlines', () => {
  it('keeps the next report at 35 seconds when the previous report finishes', async () => {
    const bodies = [reportMessage(140), reportMessage(141, 'A test report delayed by eleven seconds.')].map((message) => JSON.stringify(message));
    const requests = bodies.map((body, index) => [
      'POST /mcp HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Content-Type: application/json',
      'Accept: application/json, text/event-stream',
      'X-Api-Key: pipelined-caller-key',
      `Content-Length: ${Buffer.byteLength(body)}`,
      `Connection: ${index === 0 ? 'keep-alive' : 'close'}`,
      '',
      body,
    ].join('\r\n')).join('');
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      let raw = '';
      socket.setTimeout(18_000, () => socket.destroy(new Error('Pipelined HTTP fixture exceeded its deadline')));
      socket.on('connect', () => socket.write(requests));
      socket.on('data', (chunk) => {
        raw += chunk.toString();
        if (Array.from(raw.matchAll(/data: ([^\r\n]+)/g)).length === 2) {
          socket.destroy();
          resolve(raw);
        }
      });
      socket.on('error', reject);
      socket.on('close', () => resolve(raw));
    });
    const messages = Array.from(response.matchAll(/data: ([^\r\n]+)/g), (match) => JSON.parse(match[1]));
    expect(messages.map((message) => message.id)).toEqual([140, 141]);
    for (const message of messages) {
      expect(message.result.isError).not.toBe(true);
      expect(message.result.content[0].text).toContain('Bug report sent to the OneSource team.');
    }
    expect(observations.find((entry) => entry.event === 'assigned' && entry.id === 141)?.timeout).toBe(35_000);
  }, 20_000);

  it.each([
    [true, true, false], [false, true, false], [true, false, false], [false, false, false],
    [true, true, true], [false, true, true],
  ])('enforces processing deadlines with report first=%s, report finishing last=%s, and real API callback=%s', async (reportFirst, reportLast, realApi) => {
    const reportId = 200 + Number(reportFirst) * 10 + Number(reportLast) * 2 + Number(realApi) * 100;
    const otherId = reportId + 1;
    const report = reportMessage(reportId, reportLast ? 'A test report delayed by eleven seconds.' : 'A test report delayed by three seconds.');
    const ordinary = realApi
      ? { jsonrpc: '2.0', id: otherId, method: 'tools/call', params: { name: '1s_network_info', arguments: { network: 'ethereum' } } }
      : { jsonrpc: '2.0', id: otherId, method: 'tools/list', params: { testProcessingMs: 12_000 } };
    const upstreamBefore = apiRequests.length;
    const telemetryBefore = apiTelemetry.length;
    const messages = reportFirst ? [report, ordinary] : [ordinary, report];
    const raw = messages.map((message) => {
      const body = JSON.stringify(message);
      return ['POST /mcp HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Content-Type: application/json',
        'Accept: application/json, text/event-stream', 'X-Api-Key: synthetic-deadline-key',
        `Content-Length: ${Buffer.byteLength(body)}`, 'Connection: keep-alive', '', body].join('\r\n');
    }).join('');
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      let response = '';
      const deadline = setTimeout(() => { socket.destroy(); reject(new Error('Mixed request fixture exceeded 15 seconds')); }, 15_000);
      socket.on('connect', () => socket.write(raw));
      socket.on('data', (chunk) => {
        response += chunk.toString();
        const ordinaryCompleted = realApi ? Array.from(response.matchAll(/HTTP\/1.1 /g)).length === 2 : response.includes('"Request processing timed out"');
        if (ordinaryCompleted && response.includes(`"id":${reportId}`) && response.includes('Bug report sent to the OneSource team.')) {
          clearTimeout(deadline);
          socket.destroy();
          resolve();
        }
      });
      socket.on('error', (error) => { clearTimeout(deadline); reject(error); });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const requestObservation = observations.find((entry) => entry.event === 'request' && entry.id === otherId);
    const processingEnd = observations.find((entry) => entry.event === 'end' && entry.id === otherId);
    expect(processingEnd!.at! - requestObservation!.at!).toBeGreaterThanOrEqual(9_500);
    expect(processingEnd!.at! - requestObservation!.at!).toBeLessThan(10_800);
    if (reportLast) expect(processingEnd?.timeout).toBe(35_000);
    expect(observations.find((entry) => entry.event === 'finish' && entry.id === reportId)?.timeout).toBe(10_000);
    if (realApi) {
      expect(apiRequests.length).toBe(upstreamBefore + 1);
      expect(apiRequests.at(-1)?.closed).toBe(true);
      apiRequests.at(-1)?.release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const events = apiTelemetry.slice(telemetryBefore).filter((event) => event.tool === '1s_network_info');
      expect(events).toHaveLength(1);
      expect(events[0].success).toBe(false);
      expect(events[0].error_category).toBe('timeout');
    } else {
      expect(observations.some((entry) => entry.event === 'cancelled' && entry.id === otherId)).toBe(true);
    }
  }, 18_000);

  it('releases report tracking on an early close without affecting subsequent requests', async () => {
    const body = JSON.stringify(reportMessage(240, 'A test report delayed by eleven seconds.'));
    const socket = connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', resolve);
    });
    socket.write(['POST /mcp HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Content-Type: application/json',
      'Accept: application/json, text/event-stream', 'X-Api-Key: close-test-key',
      `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n'));
    const deadline = Date.now() + 2_000;
    while (!observations.some((entry) => entry.event === 'request' && entry.id === 240)) {
      if (Date.now() >= deadline) throw new Error('Early-close request did not start');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    socket.destroy();
    const next = await post(port, JSON.stringify({ jsonrpc: '2.0', id: 241, method: 'tools/list' }));
    expect(next.status).toBe(200);
    await next.text();
    expect(observations.find((entry) => entry.event === 'request' && entry.id === 241)?.timeout).toBe(10_000);
  }, 5_000);
});


describe('stdio report credentials', () => {
  it('forwards the configured operator key to the local destination override', async () => {
    const env = Object.fromEntries(Object.entries(fixtureEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
    env.ONESOURCE_API_KEY = 'stdio-operator-key';
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', preload, cli], env, stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const client = new Client({ name: 'stdio-report-test', version: '1' });
    try {
      await client.connect(transport);
      const before = gatewayRequests.length;
      const result = await client.callTool({ name: '1s_report_bug', arguments: { description: 'A valid report from the local operator.' } });
      expect(result.isError).not.toBe(true);
      expect(gatewayRequests).toHaveLength(before + 1);
      expect(gatewayRequests.at(-1)?.authorization).toBe('Bearer stdio-operator-key');
      expect(gatewayRequests.at(-1)?.body.context).toMatchObject({ transport: 'stdio' });
      expect(stderr).toContain('test-observation:{"event":"fetch","url":"https://untrusted.invalid/bugs"}');
    } finally {
      await client.close();
    }
  });
});


describe('hosted payment startup and caller provenance', () => {
  it.each(['x402', 'mpp'])('records an anonymous report as none with %s startup payments', async (paymentMethod) => {
    const paymentPort = await freePort();
    const env = { ...fixtureEnv, PORT: String(paymentPort), REPORT_TEST_PAYMENT_METHOD: paymentMethod };
    delete env.ONESOURCE_API_KEY;
    const child = spawn(process.execPath, ['--import', preload, cli, '--http'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    try {
      const deadline = Date.now() + 4000;
      for (;;) {
        if (child.exitCode !== null) throw new Error(`Payment fixture exited ${child.exitCode}: ${stderr}`);
        try {
          const response = await fetch(`http://127.0.0.1:${paymentPort}/health`);
          if (response.ok) break;
        } catch {}
        if (Date.now() >= deadline) throw new Error(`Payment fixture did not start: ${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(stderr).toContain(`[onesource] auth: ${paymentMethod}`);
      const before = gatewayRequests.length;
      const report = rpcPayload(await (await post(paymentPort, JSON.stringify(reportMessage(130)))).text());
      expect(report.result.isError).toBe(true);
      expect(report.result.content[0].text).toContain('Send your OneSource API key in the X-Api-Key header to report bugs.');
      expect(gatewayRequests).toHaveLength(before);
      expect(stderr).toContain('{"event":"bug_report","auth_method":"none","outcome":"authentication_required"}');
      expect(stderr).not.toContain('"event":"fetch"');
      const initialization = rpcPayload(await (await post(paymentPort, JSON.stringify({ jsonrpc: '2.0', id: 131, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'payment-startup-test', version: '1' } } }))).text());
      expect(initialization.result.serverInfo.name).toBe('onesource');
      const tools = rpcPayload(await (await post(paymentPort, JSON.stringify({ jsonrpc: '2.0', id: 132, method: 'tools/list' }))).text());
      expect(tools.result.tools.length).toBeGreaterThan(0);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.exitCode === null ? child.once('exit', () => resolve()) : resolve());
    }
  });
});
