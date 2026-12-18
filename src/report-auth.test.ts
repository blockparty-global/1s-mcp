import { describe, expect, it } from 'vitest';
import { isReportCall, resolveReportAuth } from './report-auth.js';

const reportCall = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: '1s_report_bug', arguments: { description: 'A valid report' } } };

describe('isReportCall', () => {
  it('recognizes a report call and a batch containing a report', () => {
    expect(isReportCall(reportCall)).toBe(true);
    expect(isReportCall([{ method: 'initialize' }, reportCall])).toBe(true);
  });

  it.each([null, undefined, '1s_report_bug', [], {}, { method: 'initialize' }, { method: 'tools/call', params: { name: '1s_setup_check' } }, { method: 'tools/list', params: { name: '1s_report_bug' } }, { method: 'tools/call', params: null }, [null, { method: 'initialize' }], { method: 'tools/call', params: { arguments: { name: '1s_report_bug' } } }])('rejects unrelated or malformed messages: %j', (body) => {
    expect(isReportCall(body)).toBe(false);
  });
});

describe('report credential resolution', () => {
  it('uses only explicit keys', () => {
    expect(resolveReportAuth()).toEqual({ authMethod: 'none' });
    expect(resolveReportAuth(undefined, 'caller')).toEqual({ authMethod: 'api_key', apiKey: 'caller' });
    expect(resolveReportAuth({ authMethod: 'api_key', apiKey: 'caller' }, 'caller')).toEqual({ authMethod: 'api_key', apiKey: 'caller' });
  });
  it.each(['none', 'x402', 'mpp'] as const)('never promotes %s context to key auth', (authMethod) => {
    expect(resolveReportAuth({ authMethod, apiKey: 'unexpected' })).toEqual({ authMethod });
    expect(() => resolveReportAuth({ authMethod }, 'caller')).toThrow('Conflicting bug report authentication configuration.');
  });
  it.each(['', 'a b', 'a\nb', 'é', 'a'.repeat(513)])('refuses malformed explicit key %j', (apiKey) => {
    expect(resolveReportAuth({ authMethod: 'api_key', apiKey })).toEqual({ authMethod: 'none' });
  });
  it('rejects differing duplicate keys', () => {
    expect(() => resolveReportAuth({ authMethod: 'api_key', apiKey: 'one' }, 'two')).toThrow('Conflicting bug report authentication configuration.');
  });
});
