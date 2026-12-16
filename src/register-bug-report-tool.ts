import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerRequest, ServerNotification } from '@modelcontextprotocol/sdk/types.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import type { Analytics, ErrorCategory, ToolCallEvent } from './analytics.js';
import type { ReportAuth } from './report-auth.js';
import { VERSION } from './version.js';

const DEFAULT_BUG_REPORT_URL = 'https://api.onesource.io/api/bugs';
export const BUG_REPORT_TOOL_NAMES = Object.freeze(['1s_report_bug'] as const);

const messages = {
  received: 'Bug report sent to the OneSource team. Thank you for reporting this issue.',
  authentication_required: 'Send your OneSource API key in the X-Api-Key header to report bugs.',
  authentication_rejected: 'Bug report key was rejected. Send your OneSource API key in the X-Api-Key header to report bugs.',
  invalid_report: 'Bug report is invalid. Check the report fields.',
  report_too_large: 'Bug report is too large. Use at most 32,768 bytes.',
  unsupported_media_type: 'Bug reporting rejected the request format.',
  report_limit_exceeded: 'Bug report limit reached. Try again later.',
  report_delivery_failed: 'Bug report delivery failed. The OneSource team did not receive the report.',
  report_outcome_unknown: 'Bug report delivery could not be confirmed. The report might have been delivered. Do not resend automatically.',
  reporting_unavailable: 'Bug reporting is unavailable. Try again later.',
  dependency_error: 'Bug reporting returned an unexpected response. Try again later.',
} as const;

type ReportOutcome = keyof typeof messages;

function codePointCount(value: string): number {
  return Array.from(value).length;
}

function boundedText(limit: number) {
  return z.string().refine((value) => codePointCount(value) <= limit);
}

const inputSchema = z.object({
  description: z.string().describe('Describe what went wrong and what you expected. Use 10–3,000 characters after trimming.'),
  tool_name: z.string().optional().describe('The OneSource MCP tool that produced the error. Use at most 100 characters.'),
  error_message: z.string().optional().describe('The error or relevant output. Use at most 1,000 characters.'),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional().describe('Bug severity: low, medium, high, or critical. Defaults to medium.'),
  network: z.string().optional().describe('The blockchain network involved. Use 1–100 characters after trimming.'),
  steps_to_reproduce: z.string().optional().describe('Steps to reproduce the issue. Use at most 2,000 characters.'),
}).strict();

const payloadSchema = z.object({
  description: boundedText(3000).refine((value) => codePointCount(value) >= 10),
  tool_name: boundedText(100).refine((value) => /^1s_[a-z][a-z0-9_]*[a-z0-9]$/.test(value)).optional(),
  error_message: boundedText(1000).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  network: boundedText(100).refine((value) => value.length > 0).optional(),
  steps_to_reproduce: boundedText(2000).optional(),
  context: z.object({
    mcp_version: boundedText(64).refine((value) => value.trim().length > 0),
    transport: z.enum(['http', 'stdio', 'unknown']),
    timestamp: z.string().max(40).datetime({ offset: true }),
  }).strict(),
}).strict();

function hashSession(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

export interface RegisterBugReportToolOptions {
  server: McpServer;
  analytics: Analytics;
  transport?: 'stdio' | 'http';
  bugReportUrl?: string;
  reportAuth?: ReportAuth;
}

function responseOutcome(status: number, body: unknown): ReportOutcome {
  if (status === 200) {
    return body !== null && typeof body === 'object' && !Array.isArray(body)
      && Object.keys(body).length === 1 && (body as { status?: unknown }).status === 'received'
      ? 'received' : 'dependency_error';
  }
  if (status === 502) {
    const code = body !== null && typeof body === 'object'
      ? (body as { error?: { code?: unknown } }).error?.code : undefined;
    return code === 'report_delivery_failed' || code === 'report_outcome_unknown' ? code : 'dependency_error';
  }
  switch (status) {
    case 400: return 'invalid_report';
    case 401: return 'authentication_rejected';
    case 413: return 'report_too_large';
    case 415: return 'unsupported_media_type';
    case 429: return 'report_limit_exceeded';
    case 503: return 'reporting_unavailable';
    default: return 'dependency_error';
  }
}

function errorCategory(outcome: ReportOutcome): ErrorCategory {
  switch (outcome) {
    case 'authentication_required':
    case 'authentication_rejected': return 'auth_failed';
    case 'invalid_report':
    case 'report_too_large':
    case 'unsupported_media_type': return 'invalid_params';
    case 'report_limit_exceeded': return 'rate_limit';
    default: return 'upstream_error';
  }
}

function retryMessage(value: string | null): string | undefined {
  if (value === null || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return undefined;
  return `Bug report limit reached. Try again after ${Number(value)} seconds.`;
}

export function registerBugReportTool(opts: RegisterBugReportToolOptions): number {
  const { server, analytics, transport, reportAuth } = opts;
  const bugReportUrl = transport === 'http' ? DEFAULT_BUG_REPORT_URL : opts.bugReportUrl ?? DEFAULT_BUG_REPORT_URL;
  const authMethod = reportAuth?.apiKey ? 'api_key' : reportAuth?.authMethod === 'api_key' ? 'none' : reportAuth?.authMethod ?? 'none';

  server.registerTool(
    BUG_REPORT_TOOL_NAMES[0],
    {
      title: 'Report Bug',
      description: 'Report a bug or issue to the OneSource team using your OneSource API key. Use when a tool returns an unexpected error or when you want to report a problem. No payment required.',
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input: z.infer<typeof inputSchema>, extra: RequestHandlerExtra<ServerRequest, ServerNotification>) => {
      const start = performance.now();
      const base: Omit<ToolCallEvent, 'success' | 'response_size' | 'error_category' | 'duration_ms'> = {
        type: 'tool_call',
        service: 'onesource-ops',
        tool: '1s_report_bug',
        category: 'ops',
        timestamp: new Date().toISOString(),
        input_params: Object.keys(input),
        version: VERSION,
        auth_method: authMethod,
        session_id: hashSession(extra.sessionId),
        transport,
        source: 'unified',
      };

      function result(outcome: ReportOutcome, text: string = messages[outcome]) {
        const success = outcome === 'received';
        analytics.trackTool({
          ...base,
          duration_ms: Math.round(performance.now() - start),
          success,
          response_size: text.length,
          ...(success ? {} : { error_category: errorCategory(outcome) }),
        });
        console.error(JSON.stringify({ event: 'bug_report', auth_method: authMethod, outcome }));
        return { ...(success ? {} : { isError: true }), content: [{ type: 'text' as const, text }] };
      }

      if (!reportAuth?.apiKey) return result('authentication_required');

      const validated = payloadSchema.safeParse({
        ...input,
        description: input.description.trim(),
        tool_name: input.tool_name?.trim(),
        network: input.network?.trim(),
        severity: input.severity ?? 'medium',
        context: { mcp_version: VERSION, transport: transport ?? 'unknown', timestamp: new Date().toISOString() },
      });
      if (!validated.success) return result('invalid_report');
      const body = JSON.stringify(validated.data);
      if (Buffer.byteLength(body, 'utf8') > 32_768) return result('report_too_large');

      try {
        const response = await fetch(bugReportUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reportAuth.apiKey}` },
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
        let responseBody: unknown;
        if (response.status === 200 || response.status === 502) {
          try {
            responseBody = await response.json();
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        const outcome = responseOutcome(response.status, responseBody);
        return result(outcome, outcome === 'report_limit_exceeded' ? retryMessage(response.headers.get('Retry-After')) : undefined);
      } catch {
        return result('report_outcome_unknown');
      }
    },
  );

  return 1;
}
