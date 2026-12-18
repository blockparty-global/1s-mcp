export interface ReportAuth {
  apiKey?: string;
  authMethod: 'api_key' | 'x402' | 'mpp' | 'none';
}

export function resolveReportAuth(reportAuth?: ReportAuth, alias?: string): ReportAuth {
  if (alias !== undefined && reportAuth !== undefined
    && (reportAuth.authMethod !== 'api_key' || reportAuth.apiKey !== alias)) {
    throw new Error('Conflicting bug report authentication configuration.');
  }
  const resolved = reportAuth ?? (alias === undefined ? { authMethod: 'none' as const } : { authMethod: 'api_key' as const, apiKey: alias });
  if (resolved.authMethod !== 'api_key' || !resolved.apiKey || !/^[\x21-\x7E]{1,512}$/.test(resolved.apiKey)) {
    return { authMethod: resolved.authMethod === 'api_key' ? 'none' : resolved.authMethod };
  }
  return { authMethod: 'api_key', apiKey: resolved.apiKey };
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
