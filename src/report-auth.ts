export interface ReportAuth {
  apiKey?: string;
  authMethod: 'api_key' | 'x402' | 'mpp' | 'none';
}

export function isReportCall(parsedBody: unknown): boolean {
  if (Array.isArray(parsedBody)) return parsedBody.some(isSingleReportCall);
  return isSingleReportCall(parsedBody);
}

function isSingleReportCall(message: unknown): boolean {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return false;
  const { method, params } = message as { method?: unknown; params?: unknown };
  return method === 'tools/call'
    && params !== null
    && typeof params === 'object'
    && !Array.isArray(params)
    && (params as { name?: unknown }).name === '1s_report_bug';
}
