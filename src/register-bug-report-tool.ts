import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Analytics, ErrorCategory } from './analytics.js';
import { resolveReportAuth, type ReportAuth } from './report-auth.js';
import { VERSION } from './version.js';

const DEFAULT_BUG_REPORT_URL = 'https://api.onesource.io/api/bugs';
const MANUAL_GUIDANCE = 'Report the issue manually at https://github.com/blockparty-global/1s-mcp/issues. Exclude credentials and private report details.';
export const BUG_REPORT_TOOL_NAMES = Object.freeze(['1s_report_bug'] as const);

export const REPORT_ERROR_CONTRACT = {
  invalid_report: [400, 'The report is invalid.'],
  authentication_required: [401, 'Reporting authentication is required.'],
  report_too_large: [413, 'The report exceeds the size limit.'],
  unsupported_media_type: [415, 'The report requires uncompressed JSON.'],
  method_not_allowed: [405, 'Use POST to submit a report.'],
  report_limit_exceeded: [429, 'The report limit is reached. Try again after the specified delay.'],
  report_delivery_failed: [502, 'Slack rejected the report.'],
  report_outcome_unknown: [502, 'Delivery could not be confirmed. The report might have been delivered. Do not retry automatically.'],
  reporting_unavailable: [503, 'Bug reporting is temporarily unavailable.'],
} as const;

const messages = {
  received: 'Bug report sent to the OneSource team. Thank you for reporting this issue.',
  authentication_required: 'Send your OneSource API key in the X-Api-Key header to report bugs.',
  authentication_rejected: 'Bug report key was rejected. Send your OneSource API key in the X-Api-Key header to report bugs.',
  invalid_report: 'Bug report is invalid. Check the report fields.',
  report_too_large: 'Bug report is too large. Use at most 32,768 bytes.',
  unsupported_media_type: 'Bug reporting rejected the request format.',
  method_not_allowed: 'Bug reporting rejected the request method.',
  report_limit_exceeded: 'Bug report limit reached. Try again later.',
  report_delivery_failed: 'Slack rejected the report. The report was not confirmed as received.',
  report_outcome_unknown: REPORT_ERROR_CONTRACT.report_outcome_unknown[1],
  reporting_unavailable: 'Bug reporting is unavailable. Try again later.',
  dependency_error: 'Bug reporting returned an unexpected response. Try again later.',
} as const;
type ReportOutcome = keyof typeof messages;

function boundedText(limit: number) {
  return z.string().refine((value) => Array.from(value).length <= limit);
}

const inputSchema = z.object({
  description: z.string().describe('Describe the problem and expected behavior. Use 10–3,000 characters after trimming.'),
  tool_name: z.string().optional(),
  error_message: z.string().optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  network: z.string().optional(),
  steps_to_reproduce: z.string().optional(),
}).strict();

const payloadSchema = z.object({
  description: boundedText(3000).refine((value) => Array.from(value).length >= 10),
  tool_name: boundedText(100).refine((value) => /^1s_[a-z][a-z0-9_]*[a-z0-9]$/.test(value)).optional(),
  error_message: boundedText(1000).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  network: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/).optional(),
  steps_to_reproduce: boundedText(2000).optional(),
  context: z.object({
    mcp_version: boundedText(64).refine((value) => value.trim().length > 0),
    transport: z.enum(['http', 'stdio', 'unknown']),
    timestamp: z.string().max(40).datetime({ offset: true }),
  }).strict(),
}).strict();

export interface RegisterBugReportToolOptions {
  server: McpServer;
  analytics: Analytics;
  transport?: 'stdio' | 'http';
  bugReportUrl?: string;
  reportAuth?: ReportAuth;
  apiKey?: string;
}

function responseOutcome(status: number, body: unknown): ReportOutcome {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'dependency_error';
  if (status === 200) {
    return Object.keys(body).length === 1 && (body as { status?: unknown }).status === 'received' ? 'received' : 'dependency_error';
  }
  if (Object.keys(body).length !== 1) return 'dependency_error';
  const error = (body as { error?: unknown }).error;
  if (error === null || typeof error !== 'object' || Array.isArray(error) || Object.keys(error).length !== 2) return 'dependency_error';
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !Object.hasOwn(REPORT_ERROR_CONTRACT, code)) return 'dependency_error';
  const contract = REPORT_ERROR_CONTRACT[code as keyof typeof REPORT_ERROR_CONTRACT];
  if (status !== contract[0] || message !== contract[1]) return 'dependency_error';
  return code === 'authentication_required' ? 'authentication_rejected' : code as ReportOutcome;
}

function errorCategory(outcome: ReportOutcome): ErrorCategory {
  if (outcome === 'authentication_required' || outcome === 'authentication_rejected') return 'auth_failed';
  if (['invalid_report', 'report_too_large', 'unsupported_media_type'].includes(outcome)) return 'invalid_params';
  return outcome === 'report_limit_exceeded' ? 'rate_limit' : 'upstream_error';
}

export function registerBugReportTool(opts: RegisterBugReportToolOptions): number {
  const { server, analytics, transport } = opts;
  const reportAuth = resolveReportAuth(opts.reportAuth, opts.apiKey);
  const authMethod = reportAuth.authMethod;
  const bugReportUrl = transport === 'http' ? DEFAULT_BUG_REPORT_URL : opts.bugReportUrl ?? DEFAULT_BUG_REPORT_URL;
  server.registerTool(BUG_REPORT_TOOL_NAMES[0], {
    title: 'Report bug',
    description: 'Report a bug using your OneSource API key. No payment required.',
    inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async (input, extra) => {
    const start = performance.now();
    function result(outcome: ReportOutcome, text: string = messages[outcome]) {
      const success = outcome === 'received';
      const safeText = success ? text : `${text}\n\n${MANUAL_GUIDANCE}`;
      analytics.trackTool({
        type: 'tool_call', service: 'onesource-ops', tool: '1s_report_bug', category: 'ops',
        timestamp: new Date().toISOString(), input_params: Object.keys(input), version: VERSION,
        auth_method: authMethod, session_id: extra.sessionId ? createHash('sha256').update(extra.sessionId).digest('hex').slice(0, 16) : undefined,
        transport, source: 'unified', duration_ms: Math.round(performance.now() - start),
        success, response_size: safeText.length, ...(success ? {} : { error_category: errorCategory(outcome) }),
      });
      console.error(JSON.stringify({ event: 'bug_report', auth_method: authMethod, outcome }));
      return { ...(success ? {} : { isError: true }), content: [{ type: 'text' as const, text: safeText }] };
    }
    if (!reportAuth.apiKey) return result('authentication_required');
    const validated = payloadSchema.safeParse({
      ...input, description: input.description.trim(), tool_name: input.tool_name?.trim(), network: input.network?.trim(),
      severity: input.severity ?? 'medium',
      context: { mcp_version: VERSION, transport: transport ?? 'unknown', timestamp: new Date().toISOString() },
    });
    if (!validated.success) return result('invalid_report');
    const body = JSON.stringify(validated.data);
    if (Buffer.byteLength(body, 'utf8') > 32_768) return result('report_too_large');
    try {
      const response = await fetch(bugReportUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportAuth.apiKey}` },
        body, redirect: 'manual', signal: AbortSignal.timeout(30_000),
      });
      let responseBody: unknown;
      try {
        responseBody = await response.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      const outcome = responseOutcome(response.status, responseBody);
      const retry = response.headers.get('Retry-After');
      const text = outcome === 'report_limit_exceeded' && retry !== null && /^\d+$/.test(retry) && Number.isSafeInteger(Number(retry))
        ? `Bug report limit reached. Try again after ${Number(retry)} seconds.` : undefined;
      return result(outcome, text);
    } catch {
      return result('report_outcome_unknown');
    }
  });
  return 1;
}
