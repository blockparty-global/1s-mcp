/**
 * 1s_report_bug forwards the CALLER's OneSource API key to the bug report
 * endpoint, which requires authentication (2026-12-14: the unauthenticated
 * endpoint was probed with injection payloads). A caller without a key must
 * never cause a network request, and the key must never appear in tool output
 * or analytics events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerBugReportTool } from './register-bug-report-tool.js';
import { createMcpServer } from './create-server.js';
import type { Analytics, ToolCallEvent } from './analytics.js';

const KEY = 'sk_test_0123456789abcdef0123456789abcdef';
const URL_UNDER_TEST = 'https://bugs.example.test/api/bugs';
const VALID_INPUT = {
  description: 'The block number tool returned a malformed response for ethereum.',
  tool_name: '1s_block_number',
  severity: 'medium' as const,
  network: 'ethereum',
};

function stubAnalytics(events: ToolCallEvent[]): Analytics {
  return {
    trackTool: (e: ToolCallEvent) => { events.push(e); },
    trackHttp: vi.fn(),
    trackService: vi.fn(),
    flush: vi.fn(),
    stop: vi.fn(),
  } as unknown as Analytics;
}

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

async function callBugTool(
  opts: { apiKey?: string; transport?: 'stdio' | 'http' },
  args: Record<string, unknown> = VALID_INPUT,
): Promise<{ result: ToolResult; events: ToolCallEvent[] }> {
  const events: ToolCallEvent[] = [];
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerBugReportTool({
    server,
    analytics: stubAnalytics(events),
    transport: opts.transport ?? 'http',
    bugReportUrl: URL_UNDER_TEST,
    apiKey: opts.apiKey,
  });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    const result = (await client.callTool({ name: '1s_report_bug', arguments: args })) as unknown as ToolResult;
    return { result, events };
  } finally {
    await client.close();
    await server.close();
  }
}

const text = (r: ToolResult): string => r.content.map((c) => c.text).join('\n');

describe('1s_report_bug authentication', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forwards the caller's key as a Bearer token and sends the unchanged payload", async () => {
    fetchMock.mockResolvedValue(new Response('{"status":"received"}', { status: 200 }));
    const { result } = await callBugTool({ apiKey: KEY });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('Bug report sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(URL_UNDER_TEST);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      description: VALID_INPUT.description,
      tool_name: '1s_block_number',
      severity: 'medium',
      network: 'ethereum',
    });
    expect(body.context).toMatchObject({ transport: 'http' });
    // The key travels in the header only, never in the body.
    expect(JSON.stringify(body)).not.toContain(KEY);
  });

  it('makes no request and explains why when the caller has no key', async () => {
    const { result, events } = await callBugTool({ apiKey: undefined });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/authenticated OneSource API key/);
    expect(text(result)).toContain('https://github.com/blockparty-global/1s-mcp/issues');
    // Refusals are not reported as sends.
    expect(events.every((e) => e.success !== true)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['contains a space', 'sk test'],
    ['contains CRLF (header injection)', 'sk_abc\r\nX-Evil: 1'],
    ['over 512 characters', 'k'.repeat(513)],
  ])('treats a malformed key (%s) as no key', async (_label, badKey) => {
    const { result } = await callBugTool({ apiKey: badKey });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  it.each([
    [401, /did not accept your OneSource API key/],
    [403, /did not accept your OneSource API key/],
    [429, /rate limit/i],
    [502, /temporarily unavailable/],
    [503, /temporarily unavailable/],
    [400, /rejected the report \(HTTP 400\)/],
  ])('maps endpoint status %i to a clear tool error', async (status, pattern) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'upstream detail <!channel>' }), { status }));
    const { result } = await callBugTool({ apiKey: KEY });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(pattern);
    // Upstream response bodies are never echoed to the caller.
    expect(text(result)).not.toContain('upstream detail');
  });

  it('never leaks the key into tool output or analytics, even from a failing fetch', async () => {
    fetchMock.mockRejectedValue(new Error(`connect ECONNREFUSED while sending Authorization: Bearer ${KEY}`));
    const { result, events } = await callBugTool({ apiKey: KEY });

    expect(result.isError).toBe(true);
    expect(text(result)).not.toContain(KEY);
    expect(text(result)).toContain('[redacted]');
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  it('never leaks the key on the success path either', async () => {
    fetchMock.mockResolvedValue(new Response('{"status":"received"}', { status: 200 }));
    const { result, events } = await callBugTool({ apiKey: KEY });
    expect(text(result)).not.toContain(KEY);
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  it('keeps the existing client-side validation (and does not send)', async () => {
    const short = await callBugTool({ apiKey: KEY }, { description: 'too short' });
    expect(short.result.isError).toBe(true);
    const badTool = await callBugTool({ apiKey: KEY }, { ...VALID_INPUT, tool_name: 'not-a-tool!' });
    expect(badTool.result.isError).toBe(true);
    const longNetwork = await callBugTool({ apiKey: KEY }, { ...VALID_INPUT, network: 'n'.repeat(101) });
    expect(longNetwork.result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('createMcpServer wiring', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function callThroughFactory(bugReportApiKey: string | undefined) {
    const { server } = createMcpServer({
      analytics: stubAnalytics([]),
      transport: 'http',
      bugReportUrl: URL_UNDER_TEST,
      bugReportApiKey,
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      return (await client.callTool({ name: '1s_report_bug', arguments: VALID_INPUT })) as unknown as ToolResult;
    } finally {
      await client.close();
      await server.close();
    }
  }

  it('forwards bugReportApiKey from the server options to the tool', async () => {
    fetchMock.mockResolvedValue(new Response('{"status":"received"}', { status: 200 }));
    const result = await callThroughFactory(KEY);
    expect(result.isError).toBeFalsy();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it('refuses when the factory is given no key (anonymous HTTP caller)', async () => {
    const result = await callThroughFactory(undefined);
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
