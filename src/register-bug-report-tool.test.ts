import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerBugReportTool, REPORT_ERROR_CONTRACT, type RegisterBugReportToolOptions } from './register-bug-report-tool.js';
import { createMcpServer, type CreateServerOptions } from './create-server.js';
import type { Analytics } from './analytics.js';

const versionState = vi.hoisted(() => ({ value: '5.25.1' }));
vi.mock('./version.js', () => ({ get VERSION() { return versionState.value; } }));
const description = 'The network tool returns an unexpected result.';
const activeClients: Client[] = [];

function received() { return new Response('{"status":"received"}'); }
function text(result: CallToolResult) { return result.content.map((entry) => entry.type === 'text' ? entry.text : '').join(''); }
async function connect(server: McpServer) {
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  activeClients.push(client);
  return {
    client,
    call: async (args: Record<string, unknown> = { description }) =>
      client.callTool({ name: '1s_report_bug', arguments: args }) as Promise<CallToolResult>,
  };
}
async function harness(options: Partial<Omit<RegisterBugReportToolOptions, 'server' | 'analytics'>> = {}) {
  const analytics = { trackTool: vi.fn(), trackHttp: vi.fn(), trackService: vi.fn(), flush: vi.fn(), stop: vi.fn() } satisfies Analytics;
  const server = new McpServer({ name: 'report-test', version: '1' });
  registerBugReportTool({ server, analytics, ...options });
  return { ...await connect(server), analytics };
}
const explicit = { apiKey: 'caller-private-key', authMethod: 'api_key' as const };
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => {
  versionState.value = '5.25.1';
  await Promise.all(activeClients.splice(0).map((client) => client.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('report credentials', () => {
  it.each(['none', 'x402', 'mpp'] as const)('blocks %s without fetch', async (authMethod) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ transport: 'http', reportAuth: { authMethod } });
    const result = text(await call());
    expect(result).toContain('X-Api-Key');
    expect(result).toContain('https://github.com/blockparty-global/1s-mcp/issues');
    expect(result).toContain('Exclude credentials and private report details');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['', 'key with space', 'k\r\nX-Evil: 1', 'k'.repeat(513), 'clé'])('rejects malformed key %j', async (apiKey) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ apiKey });
    expect((await call()).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['http', 'stdio'] as const)('forwards explicit key on %s only in Authorization', async (transport) => {
    const fetchMock = vi.fn().mockImplementation(received);
    vi.stubGlobal('fetch', fetchMock);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { call, analytics } = await harness({ transport, reportAuth: explicit });
    expect((await call()).isError).not.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.onesource.io/api/bugs');
    expect(request).toMatchObject({ redirect: 'manual', method: 'POST', headers: { Authorization: `Bearer ${explicit.apiKey}`, 'Content-Type': 'application/json' } });
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect(request.body).not.toContain(explicit.apiKey);
    expect(JSON.stringify(analytics.trackTool.mock.calls)).not.toContain(explicit.apiKey);
  });
  it.each([
    { apiKey: explicit.apiKey },
    { apiKey: explicit.apiKey, reportAuth: explicit },
  ])('supports registrar aliases %j', async (options) => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(received));
    const { call } = await harness(options);
    expect((await call()).isError).not.toBe(true);
  });
  it.each([
    { authMethod: 'none' as const },
    { authMethod: 'x402' as const },
    { authMethod: 'mpp' as const },
    { authMethod: 'api_key' as const, apiKey: 'different' },
  ])('rejects conflicting aliases at both boundaries %j', async (reportAuth) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(harness({ apiKey: explicit.apiKey, reportAuth })).rejects.toThrow('Conflicting bug report authentication configuration.');
    expect(() => createMcpServer({ bugReportApiKey: explicit.apiKey, reportAuth })).toThrow('Conflicting bug report authentication configuration.');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    { bugReportApiKey: explicit.apiKey },
    { reportAuth: explicit },
    { bugReportApiKey: explicit.apiKey, reportAuth: explicit },
    {},
  ])('wires factory auth without client fallback %j', async (options: CreateServerOptions) => {
    const fetchMock = vi.fn().mockImplementation(received);
    vi.stubGlobal('fetch', fetchMock);
    const { server } = createMcpServer({ ...options, transport: 'http', analytics: { trackTool: vi.fn(), trackHttp: vi.fn(), trackService: vi.fn(), flush: vi.fn(), stop: vi.fn() } });
    const { call } = await connect(server);
    const result = await call();
    expect(result.isError === true).toBe(!options.reportAuth && !options.bugReportApiKey);
    expect(fetchMock).toHaveBeenCalledTimes(options.reportAuth || options.bugReportApiKey ? 1 : 0);
  });
});

describe('report contract', () => {
  it.each(Object.entries(REPORT_ERROR_CONTRACT))('classifies exact %s fixture without echoing it', async (code, [status, message]) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code, message } }), { status }));
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: explicit });
    const result = await call();
    expect(result.isError).toBe(true);
    expect(JSON.parse(String(vi.mocked(console.error).mock.calls[0][0])).outcome).toBe(code === 'authentication_required' ? 'authentication_rejected' : code);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([
    [200, '{}'], [200, '{"status":"received","extra":"private"}'], [200, '{'], [200, 'null'],
    [302, '{}'], [418, '{}'], [400, '{"error":{"code":"invalid_report","message":"PRIVATE"}}'],
    [502, '{"error":{"code":"report_delivery_failed","message":"PRIVATE"}}'],
    [429, '{}'], [503, '{"error":"PRIVATE"}'],
  ])('rejects malformed status/body %s %s', async (status, body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })));
    const { call } = await harness({ reportAuth: explicit });
    const result = text(await call());
    expect(result).toContain('unexpected response');
    expect(result).not.toContain('PRIVATE');
  });
  it.each(['45', '45 secret', '99999999999999999999999'])('uses numeric safe Retry-After %s', async (retry) => {
    const [status, message] = REPORT_ERROR_CONTRACT.report_limit_exceeded;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'report_limit_exceeded', message } }), { status, headers: { 'Retry-After': retry } })));
    const { call } = await harness({ reportAuth: explicit });
    expect(text(await call())).toContain(retry === '45' ? 'after 45 seconds' : 'Try again later');
  });
  it.each(['TimeoutError', 'TypeError'])('reports uncertain %s without retries or exception text', async (name) => {
    const error = new Error('PRIVATE exception credentials'); error.name = name;
    const fetchMock = vi.fn().mockRejectedValue(error);
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: explicit });
    expect(text(await call())).toContain(REPORT_ERROR_CONTRACT.report_outcome_unknown[1]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('PRIVATE');
  });
});

describe('report validation and destination', () => {
  it.each([
    { description: '😀'.repeat(9) }, { description: '😀'.repeat(3001) },
    { description, tool_name: '1s_' + 'a'.repeat(98) }, { description, tool_name: 'bad' },
    { description, error_message: '😀'.repeat(1001) }, { description, steps_to_reproduce: '😀'.repeat(2001) },
    { description, network: '' }, { description, network: '😀' }, { description, network: 'a'.repeat(101) },
    { description, network: '_bad' }, { description, network: 'ethereum\nother' },
    { description, severity: 'invalid' }, { description, severity: null },
    { description, extra: 'unknown' }, { description, context: {} },
    { description: '\u0000'.repeat(3000), error_message: '\u0000'.repeat(1000), steps_to_reproduce: '\u0000'.repeat(2000) },
  ])('rejects actual SDK call %# without fetch', async (args) => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: explicit });
    expect((await call(args)).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('preserves code-point boundaries and complete text', async () => {
    const fetchMock = vi.fn().mockImplementation(received); vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: explicit });
    const args = { description: '😀'.repeat(3000), error_message: '😀'.repeat(1000), steps_to_reproduce: '😀'.repeat(2000), network: 'A'.repeat(100), tool_name: '1s_' + 'a'.repeat(97) };
    expect((await call(args)).isError).not.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject(args);
  });
  it.each([32_768, 32_769])('enforces the exact serialized byte boundary %i', async (size) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'));
    try {
      const args = { description: '\u0000'.repeat(3000), error_message: '\u0000'.repeat(1000), steps_to_reproduce: '' };
      const context = { mcp_version: versionState.value, transport: 'unknown', timestamp: new Date().toISOString() };
      const remaining = size - Buffer.byteLength(JSON.stringify({ ...args, severity: 'medium', context }));
      args.steps_to_reproduce = '\u0000'.repeat(Math.floor(remaining / 6)) + 'a'.repeat(remaining % 6);
      expect(Buffer.byteLength(JSON.stringify({ ...args, severity: 'medium', context }))).toBe(size);
      const fetchMock = vi.fn().mockImplementation(received); vi.stubGlobal('fetch', fetchMock);
      const { call } = await harness({ reportAuth: explicit });
      expect((await call(args)).isError === true).toBe(size > 32_768);
      expect(fetchMock).toHaveBeenCalledTimes(size > 32_768 ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['', 'v'.repeat(65)])('rejects invalid generated version %j', async (version) => {
    versionState.value = version; const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: explicit });
    expect((await call()).isError).toBe(true); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('accepts 64-character version and generated metadata', async () => {
    versionState.value = 'v'.repeat(64);
    const fetchMock = vi.fn().mockImplementation(received); vi.stubGlobal('fetch', fetchMock);
    const { call, client } = await harness({ reportAuth: explicit });
    expect((await call()).isError).not.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).context).toMatchObject({ mcp_version: versionState.value, transport: 'unknown' });
    expect(Object.keys((await client.listTools()).tools[0].inputSchema.properties ?? {}).sort()).toEqual(['description', 'error_message', 'network', 'severity', 'steps_to_reproduce', 'tool_name']);
  });
  it('pins hosted destination', async () => {
    const fetchMock = vi.fn().mockImplementation(received); vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: explicit, transport: 'http', bugReportUrl: 'http://127.0.0.1:1/override' });
    await call(); expect(fetchMock.mock.calls[0][0]).toBe('https://api.onesource.io/api/bugs');
  });
  it('supports local override and refuses redirects without disclosing the key', async () => {
    let targetRequests = 0;
    const target = createServer((_req, res) => { targetRequests++; res.end('{}'); });
    const gateway = createServer((_req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/leak` }); res.end(); });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    try {
      const { call } = await harness({ transport: 'stdio', reportAuth: explicit, bugReportUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/bugs` });
      expect(text(await call())).toContain('unexpected response'); expect(targetRequests).toBe(0);
    } finally {
      gateway.closeAllConnections(); target.closeAllConnections();
      await Promise.all([new Promise<void>((resolve) => gateway.close(() => resolve())), new Promise<void>((resolve) => target.close(() => resolve()))]);
    }
  });
});
