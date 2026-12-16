import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerBugReportTool, type RegisterBugReportToolOptions } from './register-bug-report-tool.js';
import type { Analytics } from './analytics.js';

const versionState = vi.hoisted(() => ({ value: '5.25.1' }));
vi.mock('./version.js', () => ({ get VERSION() { return versionState.value; } }));

const description = 'The network tool returns an unexpected result.';
const guidance = 'Send your OneSource API key in the X-Api-Key header to report bugs.';
const successText = 'Bug report sent to the OneSource team.';
const activeClients: Client[] = [];

async function harness(options: Partial<Omit<RegisterBugReportToolOptions, 'server' | 'analytics'>> = {}) {
  const analytics = { trackTool: vi.fn(), trackHttp: vi.fn(), trackService: vi.fn(), flush: vi.fn(), stop: vi.fn() } satisfies Analytics;
  const server = new McpServer({ name: 'report-test', version: '1' });
  registerBugReportTool({ server, analytics, ...options });
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  activeClients.push(client);
  const call = async (args: Record<string, unknown> = { description }) => client.callTool({ name: '1s_report_bug', arguments: args }) as Promise<CallToolResult>;
  return { client, analytics, call };
}

function resultText(result: CallToolResult): string {
  return result.content.map((entry) => entry.type === 'text' ? entry.text : '').join('');
}

function received() {
  return new Response(JSON.stringify({ status: 'received' }), { status: 200 });
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  versionState.value = '5.25.1';
  await Promise.all(activeClients.splice(0).map((client) => client.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('authenticated bug reporting', () => {
  it('blocks reporting without a caller key before fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue(received());
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ transport: 'http' });
    const result = await call();
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(guidance);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['none', 'x402', 'mpp'] as const)('blocks %s contexts and keeps initialization available', async (authMethod) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { call, client } = await harness({ transport: 'stdio', reportAuth: { authMethod } });
    expect(client.getServerVersion()?.name).toBe('report-test');
    expect(resultText(await call())).toBe(guidance);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['http', 'stdio'] as const)('forwards the caller key on %s with a manual redirect and 30-second deadline', async (transport) => {
    const fetchMock = vi.fn().mockImplementation(received);
    vi.stubGlobal('fetch', fetchMock);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const { call } = await harness({ transport, reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    const result = await call({ description: '  ' + description + '  ', network: ' ethereum ' });
    expect(result.isError).not.toBe(true);
    expect(resultText(result)).toContain(successText);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.onesource.io/api/bugs');
    expect(request).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer caller-key', 'Content-Type': 'application/json' }, redirect: 'manual' });
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
    expect(JSON.parse(request.body)).toMatchObject({ description, network: 'ethereum', severity: 'medium', context: { transport } });
    expect(request.body).not.toContain('caller-key');
  });

  it('ignores a hosted destination override', async () => {
    const fetchMock = vi.fn().mockImplementation(received);
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ transport: 'http', bugReportUrl: 'http://127.0.0.1:1/untrusted', reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    await call();
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.onesource.io/api/bugs');
  });

  it('keeps a local destination override and never follows its redirect', async () => {
    let targetRequests = 0;
    const target = createServer((_req, res) => { targetRequests++; res.end('{}'); });
    const gateway = createServer((_req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/leak` }); res.end(); });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    try {
      const { call } = await harness({ transport: 'stdio', bugReportUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/bugs`, reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
      const result = await call();
      expect(result.isError).toBe(true);
      expect(resultText(result)).toBe('Bug reporting returned an unexpected response. Try again later.');
      expect(targetRequests).toBe(0);
    } finally {
      gateway.closeAllConnections();
      target.closeAllConnections();
      await Promise.all([new Promise<void>((resolve) => gateway.close(() => resolve())), new Promise<void>((resolve) => target.close(() => resolve()))]);
    }
  });
});

describe('report response handling', () => {
  const cases = [
    [400, 'invalid_report', 'Bug report is invalid. Check the report fields.'],
    [401, 'authentication_required', 'Bug report key was rejected. Send your OneSource API key in the X-Api-Key header to report bugs.'],
    [413, 'report_too_large', 'Bug report is too large. Use at most 32,768 bytes.'],
    [415, 'unsupported_media_type', 'Bug reporting rejected the request format.'],
    [429, 'report_limit_exceeded', 'Bug report limit reached. Try again later.'],
    [502, 'report_delivery_failed', 'Bug report delivery failed. The OneSource team did not receive the report.'],
    [502, 'report_outcome_unknown', 'Bug report delivery could not be confirmed. The report might have been delivered. Do not resend automatically.'],
    [503, 'reporting_unavailable', 'Bug reporting is unavailable. Try again later.'],
    [418, 'upstream_secret', 'Bug reporting returned an unexpected response. Try again later.'],
    [302, 'upstream_secret', 'Bug reporting returned an unexpected response. Try again later.'],
    [200, 'upstream_secret', 'Bug reporting returned an unexpected response. Try again later.'],
  ] as const;

  it.each(cases)('maps %s/%s to a fixed safe error', async (status, code, expectedText) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code, message: 'UPSTREAM-SECRET-KEY report text' } }), { status }));
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    const result = await call();
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(expectedText);
    expect(resultText(result)).not.toContain('UPSTREAM-SECRET');
    expect(resultText(result)).not.toContain(successText);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['garbage', '{', 'null', '{"status":"received","extra":"secret"}'])('rejects an unexpected 200 body %s', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    expect(resultText(await call())).toBe('Bug reporting returned an unexpected response. Try again later.');
  });

  it.each([['45', 'Bug report limit reached. Try again after 45 seconds.'], ['45 secret', 'Bug report limit reached. Try again later.'], ['999999999999999999999999999999999', 'Bug report limit reached. Try again later.']])('uses only safe Retry-After seconds: %s', async (retryAfter, expectedText) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': retryAfter } })));
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    expect(resultText(await call())).toBe(expectedText);
  });

  it.each(['TimeoutError', 'TypeError'])('reports uncertain delivery on %s without retry or exception text', async (name) => {
    const error = new Error('SECRET-KEY in network exception');
    error.name = name;
    const fetchMock = vi.fn().mockRejectedValue(error);
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    expect(resultText(await call())).toBe('Bug report delivery could not be confirmed. The report might have been delivered. Do not resend automatically.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('report validation', () => {
  it.each([
    { description: '😀'.repeat(9) },
    { description: '😀'.repeat(3001) },
    { description, tool_name: '1s_' + 'a'.repeat(98) },
    { description, tool_name: 'wrong_tool' },
    { description, tool_name: '' },
    { description, error_message: '😀'.repeat(1001) },
    { description, network: '😀'.repeat(101) },
    { description, network: ' ' },
    { description, steps_to_reproduce: '😀'.repeat(2001) },
    { description: '\u0000'.repeat(3000), error_message: '\u0000'.repeat(1000), steps_to_reproduce: '\u0000'.repeat(2000) },
  ])('rejects invalid bounds without sending or truncating: case %#', async (args) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts Unicode code-point bounds and sends the complete text', async () => {
    const fetchMock = vi.fn().mockImplementation(received);
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    const args = { description: '😀'.repeat(3000), error_message: '😀'.repeat(1000), steps_to_reproduce: '😀'.repeat(2000), network: '😀'.repeat(100) };
    expect((await call(args)).isError).not.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject(args);
  });

  it('rejects unknown arguments through the SDK without an outbound report', async () => {
    const fetchMock = vi.fn().mockImplementation(received);
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    const result = await call({ description, reporter_identity: 'untrusted-identity' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(/unrecognized|unknown/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps credentials and identity fields out of the model-visible schema', async () => {
    const { client } = await harness();
    const tools = await client.listTools();
    expect(Object.keys(tools.tools[0].inputSchema.properties ?? {}).sort()).toEqual(['description', 'error_message', 'network', 'severity', 'steps_to_reproduce', 'tool_name']);
  });
});


describe('report context and telemetry', () => {
  it.each(['', 'v'.repeat(65)])('blocks an invalid generated version before fetch: case %#', async (version) => {
    versionState.value = version;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    expect((await call()).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a 64-character version and generates bounded timestamp and transport metadata', async () => {
    versionState.value = 'v'.repeat(64);
    const fetchMock = vi.fn().mockImplementation(received);
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    expect((await call()).isError).not.toBe(true);
    const context = JSON.parse(fetchMock.mock.calls[0][1].body).context;
    expect(context.mcp_version).toBe(versionState.value);
    expect(context.transport).toBe('unknown');
    expect(context.timestamp).toMatch(/Z$/);
    expect(context.timestamp.length).toBeLessThanOrEqual(40);
    expect(Number.isFinite(Date.parse(context.timestamp))).toBe(true);
  });

  it('uses the 30-second abort signal and returns uncertain delivery without retry', async () => {
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const fetchMock = vi.fn().mockImplementation((_url: string, request: RequestInit) => new Promise((_resolve, reject) => {
      request.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true });
      queueMicrotask(() => controller.abort(new DOMException('PRIVATE-TIMEOUT-DETAILS', 'TimeoutError')));
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { call } = await harness({ reportAuth: { apiKey: 'caller-key', authMethod: 'api_key' } });
    expect(resultText(await call())).toBe('Bug report delivery could not be confirmed. The report might have been delivered. Do not resend automatically.');
    expect(deadline).toHaveBeenCalledTimes(1);
    expect(deadline).toHaveBeenCalledWith(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['api_key', 'caller-private-key', 'received', true],
    ['none', undefined, 'authentication_required', false],
    ['x402', undefined, 'authentication_required', false],
    ['mpp', undefined, 'authentication_required', false],
  ] as const)('records only safe method and outcome telemetry for %s', async (authMethod, apiKey, outcome, success) => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(received));
    const { call, analytics } = await harness({ reportAuth: { apiKey, authMethod } });
    await call({ description: 'PRIVATE-REPORT-TEXT that must never appear in logs.', error_message: 'PRIVATE-RELAY-TOKEN' });
    expect(analytics.trackTool).toHaveBeenCalledTimes(1);
    const event = analytics.trackTool.mock.calls[0][0];
    expect(event).toMatchObject({ auth_method: authMethod, success, tool: '1s_report_bug' });
    const log = vi.mocked(console.error).mock.calls.map((args) => args.join('')).join('');
    expect(JSON.parse(log)).toEqual({ event: 'bug_report', auth_method: authMethod, outcome });
    const serialized = JSON.stringify([event, log]);
    for (const value of ['caller-private-key', 'PRIVATE-REPORT-TEXT', 'PRIVATE-RELAY-TOKEN']) expect(serialized).not.toContain(value);
  });

  it('records a fixed failure outcome and supported analytics error category', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'report_delivery_failed', message: 'PRIVATE-UPSTREAM' } }), { status: 502 })));
    const { call, analytics } = await harness({ reportAuth: { apiKey: 'caller-private-key', authMethod: 'api_key' } });
    await call();
    expect(analytics.trackTool.mock.calls[0][0]).toMatchObject({ auth_method: 'api_key', success: false, error_category: 'upstream_error' });
    expect(JSON.parse(String(vi.mocked(console.error).mock.calls[0][0]))).toEqual({ event: 'bug_report', auth_method: 'api_key', outcome: 'report_delivery_failed' });
  });
});
