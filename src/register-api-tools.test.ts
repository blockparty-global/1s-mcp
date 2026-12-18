import { describe, expect, it, vi } from 'vitest';
import { createMcpServer } from './create-server.js';
import type { Analytics } from './analytics.js';
import { requestScopedFetch } from './register-api-tools.js';
import { OneSourceClient } from '@one-source/api-mcp/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const ADDRESS = `0x${'1'.repeat(40)}`;

function registeredMultiBalanceTool(): {
  description: string;
  inputSchema: { safeParse(input: unknown): { success: boolean } };
} {
  const analytics = new Proxy({}, { get: () => () => {} }) as Analytics;
  const { server } = createMcpServer({ analytics });
  const registered = (server as unknown as {
    _registeredTools: Record<string, {
      description: string;
      inputSchema: { safeParse(input: unknown): { success: boolean } };
    }>;
  })._registeredTools;
  return registered['1s_multi_balance_live'];
}

describe('registerApiTools tool count', () => {
  it('reports the HTTP-registered count, not the full stdio list, in HTTP mode', () => {
    const analytics = new Proxy({}, { get: () => () => {} }) as Analytics;
    const { server, toolCount } = createMcpServer({ analytics, transport: 'http' });
    const registered = (server as unknown as {
      _registeredTools: Record<string, unknown>;
    })._registeredTools;

    // 1s_payment_mode / 1s_refund are stdio-only (module-level payment singleton
    // can't be shared across HTTP requests) — they must be absent over HTTP...
    expect(registered['1s_payment_mode']).toBeUndefined();
    expect(registered['1s_refund']).toBeUndefined();
    // ...and the reported count must match what's actually on the server, not
    // the full stdio tool list (the bug: returning allTools.length regardless
    // of transport made /health overstate HTTP's tools by 2).
    expect(toolCount).toBe(Object.keys(registered).length);
  });

  it('reports the full stdio count, including the two stdio-only payment tools', () => {
    const analytics = new Proxy({}, { get: () => () => {} }) as Analytics;
    const { server, toolCount } = createMcpServer({ analytics, transport: 'stdio' });
    const registered = (server as unknown as {
      _registeredTools: Record<string, unknown>;
    })._registeredTools;

    expect(registered['1s_payment_mode']).toBeDefined();
    expect(registered['1s_refund']).toBeDefined();
    expect(toolCount).toBe(Object.keys(registered).length);
  });
});

describe('API request cancellation', () => {
  it.each(['already-aborted', 'timeout', 'response-body', 'success'] as const)('records the real API callback outcome for %s', async (mode) => {
    const controller = new AbortController();
    const timeout = new DOMException('Request processing timed out', 'TimeoutError');
    let requests = 0;
    let upstreamClosed = false;
    let releaseResponse = () => {};
    let upstreamStarted = () => {};
    const started = new Promise<void>((resolve) => { upstreamStarted = resolve; });
    const upstream = createServer((_req, res) => {
      requests++;
      res.once('close', () => { upstreamClosed = true; });
      if (mode === 'response-body') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"data":');
      }
      releaseResponse = () => res.end(mode === 'response-body' ? '{"chain_id":1}}' : '{"data":{"chain_id":1}}');
      upstreamStarted();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const analytics = { trackTool: vi.fn(), trackHttp: vi.fn(), trackService: vi.fn(), flush: vi.fn(), stop: vi.fn() } satisfies Analytics;
    const apiClient = new OneSourceClient({
      baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      fetch: requestScopedFetch(controller.signal),
    });
    const { server } = createMcpServer({ client: apiClient, analytics, requestSignal: controller.signal, transport: 'http' });
    const client = new Client({ name: 'cancellation-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      if (mode === 'already-aborted') controller.abort(timeout);
      const pending = client.callTool({ name: '1s_network_info', arguments: { network: 'ethereum' } });
      if (mode !== 'already-aborted') {
        await started;
        if (mode === 'response-body') await vi.waitFor(() => expect(analytics.trackHttp).toHaveBeenCalledWith(expect.objectContaining({ http_status: 200 })));
        if (mode === 'success') releaseResponse();
        else controller.abort(timeout);
      }
      const result = await pending;
      expect(result.isError === true).toBe(mode !== 'success');
      expect(JSON.stringify(result)).toContain(mode === 'success' ? 'chain_id' : 'Request processing timed out');
      expect(requests).toBe(mode === 'already-aborted' ? 0 : 1);
      if (mode !== 'already-aborted') await vi.waitFor(() => expect(upstreamClosed).toBe(true));
      if (mode !== 'success') releaseResponse();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(analytics.trackTool).toHaveBeenCalledTimes(1);
      expect(analytics.trackTool.mock.calls[0][0]).toMatchObject({ tool: '1s_network_info', success: mode === 'success' });
      if (mode !== 'success') expect(analytics.trackTool.mock.calls[0][0].response_size).toBe(0);
      expect(analytics.trackTool.mock.calls.some(([event]) => event.success)).toBe(mode === 'success');
    } finally {
      await client.close();
      await server.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('preserves an upstream abort signal and blocks an already-aborted fetch', async () => {
    const request = new AbortController();
    const upstream = new AbortController();
    const fetchImpl = vi.fn().mockImplementation(async (_input, init) => {
      expect(init.signal).not.toBe(request.signal);
      expect(init.signal).not.toBe(upstream.signal);
      upstream.abort();
      return new Response('{}');
    });
    await expect(requestScopedFetch(request.signal, fetchImpl)('http://127.0.0.1:1', { signal: upstream.signal })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    request.abort();
    await expect(requestScopedFetch(request.signal, fetchImpl)('http://127.0.0.1:1')).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('1s_multi_balance_live registration contract', () => {
  it('accepts at most 20 caller-supplied token addresses', () => {
    const tool = registeredMultiBalanceTool();
    const twenty = Array(20).fill(ADDRESS).join(',');
    const twentyOne = Array(21).fill(ADDRESS).join(',');

    expect(tool.inputSchema.safeParse({ address: ADDRESS, tokens: twenty }).success).toBe(true);
    expect(tool.inputSchema.safeParse({ address: ADDRESS, tokens: twentyOne }).success).toBe(false);
  });

  it('describes the bounded query without implying discovery or aggregation', () => {
    const { description } = registeredMultiBalanceTool();

    expect(description).toContain('up to 20 caller-supplied ERC20 contract addresses');
    expect(description).toContain('Tokens are queried, not discovered');
    expect(description).toContain('does not calculate a portfolio value');
    expect(description).toContain('exceeding the 20-token cap rejects the request');
  });
});
