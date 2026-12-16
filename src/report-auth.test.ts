import { describe, expect, it } from 'vitest';
import { isReportCall } from './report-auth.js';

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
