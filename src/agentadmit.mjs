// Everything that talks to AgentAdmit lives here so the tool handlers stay
// about the database. Verification goes through the official Node SDK
// (mandatory introspection: no local decode). Consent links are minted with
// one API call, exactly as the MCP Operator Guide describes.
import { createHash } from 'node:crypto';
import { loadConfig, getConfig, validateAgentToken, reportOutcome, ConfirmationRequiredError, VerifyRefusedError } from '@agentadmit/sdk';

let loaded = false;
export function init(configPath = process.env.AGENTADMIT_CONFIG || 'agentadmit.yaml') {
  if (!loaded) { loadConfig(configPath); loaded = true; }
  return getConfig();
}

function apiBase() {
  return (getConfig().agentadmit_api_url || 'https://api.agentadmit.com').replace(/\/$/, '');
}

/** sha256:<hex> over the exact tool arguments (minus the credential fields),
 * so a confirmation covers this payload, not just the tool name. */
export function argsDigest(args) {
  const { agentadmit_token: _t, action_attestation_id: _a, ...rest } = args;
  const canonical = JSON.stringify(rest, Object.keys(rest).sort());
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

/**
 * Mint a hosted consent link for a user who has no token yet. The link is
 * the credential: hand it to the human, never to the agent alone. Presence
 * is required, so clicking through the page is not enough: it asks for a
 * user-verified passkey signature.
 */
export async function mintConsentLink({ userId, scopes, recommended, purpose }) {
  const cfg = getConfig();
  const res = await fetch(`${apiBase()}/api/v1/apps/${cfg.app_id}/consent-sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user_id: userId,
      allowed_scopes: scopes,
      recommended_scopes: recommended,
      duration_options: ['1h', '24h', '7d'],
      purpose,
      presence: 'required',
      expires_in: 900,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`AgentAdmit consent-session mint failed: ${res.status} ${data.error || ''}`.trim());
  return { url: data.session_url, expires_at: data.expires_at, presence_mode: data.presence_mode };
}

/**
 * Verify one tool call against the hosted service. Returns the agent context
 * on success. Throws typed outcomes the server turns into tool errors:
 *   ConfirmationRequiredError  → hand the human the confirmation link
 *   VerifyRefusedError         → insufficient_scope / bound_exceeded /
 *                                confirmation_declined / …
 *   Error('Token is not active: …') → revoked / expired / unknown token
 */
export async function verifyToolCall({ token, tool, scope, args, summary, attestationId }) {
  return validateAgentToken(token, {
    scope_used: scope,
    method: 'TOOL',
    endpoint: `/tools/${tool}`,
    request_digest: argsDigest(args),
    action_summary: summary,
    ...(attestationId ? { action_attestation_id: attestationId } : {}),
  });
}

/**
 * The hosted consent page hands the human a ONE-TIME connection token
 * (ag_ct_…). Exchanging it for the access token (ag_at_…) is the server's
 * job, not the human's: POST /api/v1/exchange with no API key (the
 * connection token is the credential). Single use — the access token that
 * comes back is what the agent presents from then on.
 */
export async function exchangeConnectionToken(connectionToken, { agentLabel = 'Coding agent (demo)' } = {}) {
  const res = await fetch(`${apiBase()}/api/v1/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: connectionToken, agent_label: agentLabel }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`exchange_failed: ${data.error || res.status}`);
  return { accessToken: data.access_token, connectionId: data.connection_id, scopes: data.scopes, expiresAt: data.expires_at };
}

/**
 * Tell AgentAdmit how a permitted tool call ended. The verify answer carries
 * the id of the audit row written for the call (`audit_row_id`); the report
 * is stored as a row of its own beside it. It is this server's word about its
 * own work: AgentAdmit recorded the authorization, it did not watch the
 * database.
 *
 * Sent once, by hand, after the database statement, and only by the tools
 * that change something. A report that is refused (429), fails or gets no
 * answer in time is written to stderr (stdout belongs to the MCP transport)
 * and never changes the tool's answer. The time limit bounds how long the
 * tool waits, not the report: one without an answer may still have been
 * stored. The same report can be sent again for the same audit row id; the
 * service answers with the row it already has.
 */
export async function reportToolOutcome(ctx, outcome, { timeoutMs = 5000 } = {}) {
  const rowId = ctx && typeof ctx.audit_row_id === 'string' ? ctx.audit_row_id : null;
  if (!rowId) {
    console.error(`[agentadmit] outcome "${outcome}" not reported: the verify answer carried no audit_row_id`);
    return null;
  }
  let timer;
  try {
    return await Promise.race([
      // No status class: a tool call has no HTTP response of its own.
      reportOutcome(rowId, outcome, null),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs); }),
    ]);
  } catch (err) {
    console.error(`[agentadmit] outcome "${outcome}" for audit row ${rowId} was not confirmed as stored: ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export { ConfirmationRequiredError, VerifyRefusedError };
