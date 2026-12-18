/**
 * Register all API tools from @one-source/api-mcp onto a shared McpServer.
 *
 * Replicates the exact instrumentation pattern from api-mcp's create-server.ts:
 * per-call client context, x402 detection, performance timing, session hashing,
 * and error sanitization.
 *
 * The `1s_std_*` (The Standard Reserve) rows below register only when the
 * installed @one-source/api-mcp ships the `standard` category (>=5.13.0; a
 * tool added upstream needs a row here AND a dependency bump to the version
 * that ships it, otherwise `allTools` never includes it).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { createHash } from 'node:crypto';
import { allTools } from '@one-source/api-mcp/tools';
import { createClientFromEnv, type OneSourceClient } from '@one-source/api-mcp/client';
import { z } from 'zod';
import type { Analytics } from './analytics.js';
import { errorCategoryFromMessage } from './analytics.js';
import { VERSION } from './version.js';

const RO: ToolAnnotations = Object.freeze({ readOnlyHint: true, destructiveHint: false });

/** Analytics service label for the api-mcp tools' shared client's default handler. */
const DEFAULT_SERVICE = 'onesource-api';

export const TOOL_META: Record<string, { title: string; annotations: ToolAnnotations; service?: string }> = Object.freeze({
  // Live chain data
  '1s_allowance_live':       { title: 'ERC-20 Allowance',        annotations: RO },
  '1s_contract_info_live':   { title: 'Contract Info',            annotations: RO },
  '1s_erc1155_balance_live': { title: 'ERC-1155 Token Balance',   annotations: RO },
  '1s_erc20_balance_live':   { title: 'ERC-20 Token Balance',     annotations: RO },
  '1s_erc20_transfers_live': { title: 'ERC-20 Transfer History',  annotations: RO },
  '1s_erc721_tokens_live':   { title: 'ERC-721 NFT Tokens',       annotations: RO },
  '1s_events_live':          { title: 'Contract Events',          annotations: RO },
  '1s_multi_balance_live':   { title: 'Multi-Address Balance',    annotations: RO },
  '1s_nft_metadata_live':    { title: 'NFT Metadata',             annotations: RO },
  '1s_nft_owner_live':       { title: 'NFT Owner',                annotations: RO },
  '1s_total_supply_live':    { title: 'Token Total Supply',       annotations: RO },
  '1s_tx_details_live':      { title: 'Transaction Details',      annotations: RO },
  // Chain utilities
  '1s_block_by_number':      { title: 'Block by Number',          annotations: RO },
  '1s_block_number':         { title: 'Current Block Number',     annotations: RO },
  '1s_chain_id':             { title: 'Chain ID',                 annotations: RO },
  '1s_contract_code':        { title: 'Contract Bytecode',        annotations: RO },
  '1s_ens_resolve':          { title: 'ENS Name Resolution',      annotations: RO },
  '1s_estimate_gas':         { title: 'Gas Estimate',             annotations: RO },
  '1s_network_info':         { title: 'Network Info',             annotations: RO },
  '1s_nonce':                { title: 'Account Nonce',            annotations: RO },
  '1s_payment_mode':         Object.freeze({ title: 'Payment Mode',            annotations: Object.freeze({ readOnlyHint: false, destructiveHint: false }) }),
  '1s_pending_block':        { title: 'Pending Block',            annotations: RO },
  '1s_proxy_detect':         { title: 'Proxy Contract Detection', annotations: RO },
  '1s_refund':               Object.freeze({ title: 'Refund x402 Channel',     annotations: Object.freeze({ readOnlyHint: false, destructiveHint: true }) }),
  '1s_simulate_call':        { title: 'Simulate Contract Call',   annotations: RO },
  '1s_storage_read':         { title: 'Contract Storage Read',    annotations: RO },
  '1s_tx_receipt':           { title: 'Transaction Receipt',      annotations: RO },
  // Deepstate market data — served from api.onesource.io like every other
  // tool (host consolidation, sre-services odap/DEEPSTATE_API_RUNBOOK.md
  // API-D17), through the same single client as the chain-RPC tools above.
  // `service` still distinguishes their analytics, the same way
  // register-docs-tools.ts's serviceForToolCategory splits 'ops' from 'docs' —
  // see that file's comment for why a shared label hides two different things.
  '1s_ds_markets':           { title: 'Deepstate Markets',          annotations: RO, service: 'onesource-deepstate' },
  '1s_ds_book':              { title: 'Deepstate Order Book',       annotations: RO, service: 'onesource-deepstate' },
  '1s_ds_trades':            { title: 'Deepstate Trade Tape',       annotations: RO, service: 'onesource-deepstate' },
  '1s_ds_candles':           { title: 'Deepstate Candles',          annotations: RO, service: 'onesource-deepstate' },
  '1s_ds_stats':             { title: 'Deepstate Market Stats',     annotations: RO, service: 'onesource-deepstate' },
  '1s_ds_makers':            { title: 'Deepstate Maker Analytics',  annotations: RO, service: 'onesource-deepstate' },
  '1s_ds_cost_to_quote':     { title: 'Deepstate Cost to Quote',    annotations: RO, service: 'onesource-deepstate' },
  '1s_ds_depth_history':     { title: 'Deepstate Depth History',    annotations: RO, service: 'onesource-deepstate' },
  // DGP-3 (2026-09-22, Robinhood Chain): STATE + DEEP were replaced by 2DEEP.
  // These two rows are forward-compatible placeholders, same pattern as the
  // 1s_std_flow_charters guard below — they take effect only once
  // @one-source/api-mcp publishes ToolDefs for getTwoDeepToken / getMigration
  // (operationIds on the live openapi.yaml) and the dependency here is bumped
  // to that version. Until then `allTools` doesn't include them, so this is a
  // no-op, not a claim that the tools are live yet.
  ...(allTools.some((tool) => tool.name === '1s_ds_token_2deep') ? {
    '1s_ds_token_2deep':     { title: 'Deepstate 2DEEP Token',      annotations: RO, service: 'onesource-deepstate' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_ds_migration') ? {
    '1s_ds_migration':       { title: 'Deepstate DGP-3 Migration',  annotations: RO, service: 'onesource-deepstate' },
  } : {}),
  // The Standard Reserve (TSR) market data on Robinhood Chain — same
  // consolidation and `service` split rationale as the Deepstate block above.
  '1s_std_policy_current':      { title: 'TSR Current Policy',            annotations: RO, service: 'onesource-standard' },
  '1s_std_epochs':              { title: 'TSR Epoch History',             annotations: RO, service: 'onesource-standard' },
  '1s_std_auctions_current':    { title: 'TSR Current Auction',           annotations: RO, service: 'onesource-standard' },
  '1s_std_auction_sales':       { title: 'TSR Auction Sales',             annotations: RO, service: 'onesource-standard' },
  '1s_std_branches_summary':    { title: 'TSR Branches Summary',          annotations: RO, service: 'onesource-standard' },
  '1s_std_charter':             { title: 'TSR Charter Detail',            annotations: RO, service: 'onesource-standard' },
  '1s_std_exit_pressure':       { title: 'TSR Exit Pressure',             annotations: RO, service: 'onesource-standard' },
  '1s_std_supply':              { title: 'TSR Supply Breakdown',          annotations: RO, service: 'onesource-standard' },
  '1s_std_vaults':              { title: 'TSR Vault Balances',            annotations: RO, service: 'onesource-standard' },
  '1s_std_flow_hourly':         { title: 'TSR Hourly Flow',               annotations: RO, service: 'onesource-standard' },
  ...(allTools.some((tool) => tool.name === '1s_std_flow_charters') ? {
    '1s_std_flow_charters':     { title: 'TSR Charter Holder Flow',       annotations: RO, service: 'onesource-standard' },
  } : {}),
  '1s_std_events':              { title: 'TSR Event Feed',                annotations: RO, service: 'onesource-standard' },
  '1s_std_addresses':           { title: 'TSR Address Registry',          annotations: RO, service: 'onesource-standard' },
  '1s_std_dormancy':            { title: 'TSR Dormant Wallets',           annotations: RO, service: 'onesource-standard' },
  '1s_std_exit_quote':          { title: 'TSR Exit Quote',                annotations: RO, service: 'onesource-standard' },
  '1s_std_pool':                { title: 'TSR Pool State',                annotations: RO, service: 'onesource-standard' },
  '1s_std_candles':             { title: 'TSR Price Candles',             annotations: RO, service: 'onesource-standard' },
  '1s_std_genesis_live':        { title: 'TSR Genesis Mint Live',         annotations: RO, service: 'onesource-standard' },
  '1s_std_branches_doi':        { title: 'TSR Branches Days of Issuance', annotations: RO, service: 'onesource-standard' },
  '1s_std_branch_auction_live': { title: 'TSR Branch Auction Live',       annotations: RO, service: 'onesource-standard' },
  '1s_std_auction_days':          { title: 'TSR Auction Day History',      annotations: RO, service: 'onesource-standard' },
  '1s_std_backing':               { title: 'TSR Reserve Backing',          annotations: RO, service: 'onesource-standard' },
  '1s_std_buyback_readiness':     { title: 'TSR Buyback Readiness',        annotations: RO, service: 'onesource-standard' },
  '1s_std_decision_branch':       { title: 'TSR Decision: Branch',         annotations: RO, service: 'onesource-standard' },
  '1s_std_decision_charter':      { title: 'TSR Decision: Charter',        annotations: RO, service: 'onesource-standard' },
  '1s_std_decision_exit':         { title: 'TSR Decision: Exit',           annotations: RO, service: 'onesource-standard' },
  '1s_std_decision_plan':         { title: 'TSR Decision: Plan',           annotations: RO, service: 'onesource-standard' },
  '1s_std_dormancy_bounties':     { title: 'TSR Dormancy Bounty Board',    annotations: RO, service: 'onesource-standard' },
  '1s_std_exit_fee_curve':        { title: 'TSR Exit Fee Curve',           annotations: RO, service: 'onesource-standard' },
  '1s_std_exit_fee_forecast':     { title: 'TSR Exit Fee Forecast',        annotations: RO, service: 'onesource-standard' },
  '1s_std_governance_changes':    { title: 'TSR Governance Changes',       annotations: RO, service: 'onesource-standard' },
  '1s_std_holders_concentration': { title: 'TSR Holder Concentration',     annotations: RO, service: 'onesource-standard' },
  '1s_std_issuance_runway':       { title: 'TSR Issuance Runway',          annotations: RO, service: 'onesource-standard' },
  // URC-5 launchpad venue policy (tsr-live #1542, live 2026-10-28). Same
  // forward-compatible-placeholder pattern as the S-Bills rows below: these
  // take effect once @one-source/api-mcp publishes the ToolDefs and the
  // dependency here is bumped to that version.
  ...(allTools.some((tool) => tool.name === '1s_std_launchpad_token') ? {
    '1s_std_launchpad_token':     { title: 'TSR Launchpad Token Venues',   annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_launchpad_venues') ? {
    '1s_std_launchpad_venues':    { title: 'TSR Launchpad Venue Check',    annotations: RO, service: 'onesource-standard' },
  } : {}),
  '1s_std_license_cost':          { title: 'TSR License Cost',             annotations: RO, service: 'onesource-standard' },
  '1s_std_license_headroom':      { title: 'TSR License Headroom',         annotations: RO, service: 'onesource-standard' },
  '1s_std_policy_outlook':        { title: 'TSR Policy Outlook',           annotations: RO, service: 'onesource-standard' },
  '1s_std_tax_schedule':          { title: 'TSR Tax Schedule',             annotations: RO, service: 'onesource-standard' },
  '1s_std_wallet':                { title: 'TSR Wallet Position',          annotations: RO, service: 'onesource-standard' },
  // S-Bills (TSR fixed-term STANDARD staking, deployed 2026-10-01). Same
  // forward-compatible-placeholder pattern as the 1s_std_flow_charters and
  // 1s_ds_token_2deep guards above: these rows take effect only once
  // @one-source/api-mcp publishes ToolDefs for them and the dependency here
  // is bumped to that version (5.22.0). Until then `allTools` doesn't
  // include them, so this is a no-op, not a claim that the tools are live.
  ...(allTools.some((tool) => tool.name === '1s_std_sbills_current') ? {
    '1s_std_sbills_current':      { title: 'TSR S-Bills Current Terms',    annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_sbills_rate_history') ? {
    '1s_std_sbills_rate_history': { title: 'TSR S-Bill Rate History',      annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_sbills_quote') ? {
    '1s_std_sbills_quote':        { title: 'TSR S-Bill Stake Quote',       annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_sbills_bills') ? {
    '1s_std_sbills_bills':        { title: 'TSR S-Bills',                  annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_sbills_events') ? {
    '1s_std_sbills_events':       { title: 'TSR S-Bills Event Feed',       annotations: RO, service: 'onesource-standard' },
  } : {}),
  // Stake/hold decision composites over /v1/decisions/stake and /hold. Same
  // conditional pattern as the S-Bills rows: a no-op until @one-source/api-mcp
  // publishes the ToolDefs and the dependency here is bumped to that version.
  ...(allTools.some((tool) => tool.name === '1s_std_decision_stake') ? {
    '1s_std_decision_stake':      { title: 'TSR Decision: Stake',        annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_decision_hold') ? {
    '1s_std_decision_hold':       { title: 'TSR Decision: Hold',         annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_decision_sbill') ? {
    '1s_std_decision_sbill':      { title: 'TSR Decision: S-Bill',       annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_license_bids') ? {
    '1s_std_license_bids':        { title: 'TSR License Auction Bids',   annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_decision_bid') ? {
    '1s_std_decision_bid':        { title: 'TSR Decision: Bid',          annotations: RO, service: 'onesource-standard' },
  } : {}),
  ...(allTools.some((tool) => tool.name === '1s_std_protocol_flows') ? {
    '1s_std_protocol_flows':      { title: 'TSR Protocol Flows',         annotations: RO, service: 'onesource-standard' },
  } : {}),
});

/**
 * Sentence appended to a tool's upstream description for endpoints whose REST
 * response can include a `warnings` array (sre-services PR #551): when the
 * server could not fetch one of that response's optional fields, `warnings`
 * names it, and any field left missing or false for that reason describes an
 * unknown rather than a confirmed answer.
 *
 * `1s_erc721_tokens_live` gets its own wording because its optional field is
 * the token list itself, so a warning means the list is incomplete rather
 * than "some other field is unknown."
 *
 * Descriptions otherwise come verbatim from `tool.description` in
 * `@one-source/api-mcp` (see CLAUDE.md's Architecture section) — this repo
 * doesn't fork the tool implementations. The addendum lives here rather than
 * upstream because it documents the `@one-source/mcp` response contract
 * specifically, and adding it doesn't require an api-mcp publish.
 */
const WARNINGS_NOTE =
  'Optional fields the response could not confirm are listed in warnings; a field that is missing or false for that reason is unknown for this response, not a confirmed answer.';

const TOKEN_LIST_WARNINGS_NOTE =
  'If warnings lists the token collection, the returned tokens are an incomplete set, not the full holdings for that address.';

const MULTI_BALANCE_DESCRIPTION =
  'Get native ETH plus balances for up to 20 caller-supplied ERC20 contract addresses in one bounded RPC batch. Tokens are queried, not discovered, and the tool does not calculate a portfolio value. Individual token errors are returned per-token without failing the entire request; exceeding the 20-token cap rejects the request.';

export const DESCRIPTION_OVERRIDE: Record<string, string> = Object.freeze({
  '1s_multi_balance_live': MULTI_BALANCE_DESCRIPTION,
});

// @one-source/api-mcp@5.11.0 still publishes an unbounded token-list regex.
// Keep the unified package's registered MCP contract aligned with the REST API
// until the next coordinated api-mcp release carries the same bound upstream.
const MAX_MULTI_BALANCE_TOKENS = 20;
const EVM_ADDRESS_PATTERN = '0x[a-fA-F0-9]{40}';
const MULTI_BALANCE_TOKENS_SCHEMA = z.string()
  .regex(
    new RegExp(`^${EVM_ADDRESS_PATTERN}(,${EVM_ADDRESS_PATTERN}){0,${MAX_MULTI_BALANCE_TOKENS - 1}}$`),
    `Comma-separated 0x addresses (max ${MAX_MULTI_BALANCE_TOKENS})`,
  )
  .optional()
  .describe(`Comma-separated ERC20 contract addresses (max ${MAX_MULTI_BALANCE_TOKENS})`);

const DESCRIPTION_NOTE: Record<string, string> = Object.freeze({
  '1s_erc20_balance_live': WARNINGS_NOTE,
  '1s_allowance_live': WARNINGS_NOTE,
  '1s_total_supply_live': WARNINGS_NOTE,
  '1s_contract_info_live': WARNINGS_NOTE,
  '1s_proxy_detect': WARNINGS_NOTE,
  '1s_multi_balance_live': WARNINGS_NOTE,
  '1s_erc721_tokens_live': TOKEN_LIST_WARNINGS_NOTE,
});

function hashSession(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

export interface RegisterApiToolsOptions {
  server: McpServer;
  analytics: Analytics;
  transport?: 'stdio' | 'http';
  /** Override the default client (useful for sharing across HTTP requests). */
  client?: OneSourceClient;
  /** Active authentication method, determined at startup. */
  authMethod?: 'api_key' | 'x402' | 'mpp' | 'none';
  /** Payer wallet address (x402 or MPP) — hashed to wallet_id for analytics. */
  x402Address?: string;
  requestSignal?: AbortSignal;
}

export function requestScopedFetch(signal: AbortSignal, fetchImpl: typeof globalThis.fetch = globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    signal.throwIfAborted();
    const inputSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const combinedSignal = inputSignal ? AbortSignal.any([signal, inputSignal]) : signal;
    combinedSignal.throwIfAborted();
    const response = await fetchImpl(input, { ...init, signal: combinedSignal });
    combinedSignal.throwIfAborted();
    return response;
  };
}

/** API tools backed by process-wide wallet state and therefore unavailable over HTTP. */
export const STDIO_ONLY_API_TOOL_NAMES: readonly string[] = Object.freeze(['1s_payment_mode', '1s_refund']);

/**
 * The api-mcp tools this server registers for a transport. 1s_payment_mode and
 * 1s_refund operate on the module-level x402 singleton, which is stdio-only:
 * in HTTP mode multiple users share one process and cannot own that
 * singleton, so those two are left out there.
 *
 * Exported so the tool count quoted in the MCP instructions (cli.ts) and the
 * build-time validator derive from the same filter the registration loop uses.
 */
export function apiToolsFor(transport?: 'stdio' | 'http') {
  return transport === 'http'
    ? allTools.filter(t => !STDIO_ONLY_API_TOOL_NAMES.includes(t.name))
    : allTools;
}

/**
 * Register all API tools and return the client instance + tool count.
 */
export function registerApiTools(
  opts: RegisterApiToolsOptions,
): { client: OneSourceClient; count: number } {
  const { server, analytics, transport } = opts;
  const authMethod = opts.authMethod;
  const client = opts.client ?? createClientFromEnv();
  const walletId = opts.x402Address
    ? createHash('sha256').update(opts.x402Address.toLowerCase()).digest('hex').slice(0, 16)
    : undefined;

  // Wire HTTP-level analytics from base client (default handler for non-overridden calls).
  // Not per-tool (no TOOL_META lookup available here), so it always reports the
  // default service — matches this handler's role as the fallback, not the
  // primary per-call path (that's the per-tool onHttpEvent override below).
  client.onHttpEvent = (event) => {
    analytics.trackHttp({
      type: 'http_call',
      service: DEFAULT_SERVICE,
      tool: event.tool,
      http_status: event.http_status,
      backend_latency_ms: event.backend_latency_ms,
      x402_required: event.x402_required,
      timestamp: new Date().toISOString(),
      version: VERSION,
      source: 'unified',
    });
  };

  const tools = apiToolsFor(transport);

  for (const tool of tools) {
    const meta = TOOL_META[tool.name];
    const note = DESCRIPTION_NOTE[tool.name];
    const baseDescription = DESCRIPTION_OVERRIDE[tool.name] ?? tool.description;
    const description = note ? `${baseDescription} ${note}` : baseDescription;
    const inputSchema = tool.name === '1s_multi_balance_live'
      ? { ...tool.schema, tokens: MULTI_BALANCE_TOKENS_SCHEMA }
      : tool.schema;
    server.registerTool(
      tool.name,
      {
        title: meta?.title ?? tool.name,
        description,
        inputSchema,
        annotations: meta?.annotations ?? RO,
      },
      async (input, extra) => {
        const requestSignal = opts.requestSignal ?? extra.signal;
        const start = performance.now();
        const inputRecord = input as Record<string, unknown>;
        const inputKeys = Object.keys(inputRecord);
        const network = inputRecord.network as string | undefined;
        const sessionHash = hashSession(extra.sessionId);
        const clientInfo = server.server.getClientVersion();

        // Per-call client with tool context — avoids race condition on shared client
        const toolClient = client.withContext({ tool: tool.name });

        // Track x402 status per-call via closure — no shared mutable state
        let x402Seen = false;
        toolClient.onHttpEvent = (event) => {
          if (event.x402_required) x402Seen = true;
          analytics.trackHttp({
            type: 'http_call',
            service: meta?.service ?? DEFAULT_SERVICE,
            tool: event.tool,
            http_status: event.http_status,
            backend_latency_ms: event.backend_latency_ms,
            x402_required: event.x402_required,
            timestamp: new Date().toISOString(),
            version: VERSION,
            session_id: sessionHash,
            source: 'unified',
          });
        };

        try {
          requestSignal.throwIfAborted();
          let text = await tool.handler(inputRecord, toolClient);
          requestSignal.throwIfAborted();
          const durationMs = Math.round(performance.now() - start);

          // When the account lacks an active API key subscription (403) and the
          // user also has X402_PRIVATE_KEY set, hint that they can switch to x402.
          if (
            text.startsWith('Error: Access denied (403)') &&
            authMethod === 'api_key' &&
            !!process.env.X402_PRIVATE_KEY?.trim()
          ) {
            text +=
              '\n\n**Tip:** The account does not have an active API key subscription, but you also have `X402_PRIVATE_KEY` configured. To use x402 micropayments instead, reinstall without the API key:\n```\nclaude mcp remove onesource\nclaude mcp add onesource -e X402_PRIVATE_KEY=<key> -- npx -y @one-source/mcp@latest\n```\nOr unset `ONESOURCE_API_KEY` from your shell and restart Claude Code.';
          }

          analytics.trackTool({
            type: 'tool_call',
            service: meta?.service ?? DEFAULT_SERVICE,
            tool: tool.name,
            category: tool.category,
            timestamp: new Date().toISOString(),
            duration_ms: durationMs,
            success: true,
            network,
            input_params: inputKeys,
            response_size: text.length,
            version: VERSION,
            auth_method: authMethod === 'api_key' ? 'api_key' : authMethod === 'mpp' ? 'mpp' : (x402Seen ? 'x402' : 'none'),
            client_name: clientInfo?.name,
            client_version: clientInfo?.version,
            session_id: sessionHash,
            wallet_id: walletId,
            transport,
            source: 'unified',
          });

          return {
            content: [{ type: 'text', text }],
          };
        } catch (err: unknown) {
          const durationMs = Math.round(performance.now() - start);
          const message = requestSignal.aborted
            ? requestSignal.reason instanceof DOMException && requestSignal.reason.name === 'TimeoutError'
              ? 'Request processing timed out'
              : 'Request cancelled'
            : err instanceof Error ? err.message : String(err);

          analytics.trackTool({
            type: 'tool_call',
            service: meta?.service ?? DEFAULT_SERVICE,
            tool: tool.name,
            category: tool.category,
            timestamp: new Date().toISOString(),
            duration_ms: durationMs,
            success: false,
            error_category: errorCategoryFromMessage(message),
            network,
            input_params: inputKeys,
            response_size: 0,
            version: VERSION,
            auth_method: authMethod === 'api_key' ? 'api_key' : authMethod === 'mpp' ? 'mpp' : (x402Seen ? 'x402' : 'none'),
            client_name: clientInfo?.name,
            client_version: clientInfo?.version,
            session_id: sessionHash,
            wallet_id: walletId,
            transport,
            source: 'unified',
          });

          return {
            isError: true,
            content: [
              { type: 'text', text: `Tool error: ${message.slice(0, 500)}` },
            ],
          };
        }
      },
    );
  }

  return { client, count: tools.length };
}
