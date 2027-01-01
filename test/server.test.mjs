import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDb, seed } from '../src/db.mjs';
import { init } from '../src/agentadmit.mjs';
import { buildServer } from '../src/server.mjs';

// The SDK reads its config from a yaml file; give it a throwaway one.
const dir = mkdtempSync(join(tmpdir(), 'aa-showcase-'));
const cfgPath = join(dir, 'agentadmit.yaml');
writeFileSync(cfgPath, 'app_id: "app_test"\napi_key: "aa_test_fixture"\napi_base_url: "https://example.com"\nscopes: []\n');
init(cfgPath);

const calls = [];
let verifyResponses = [];
let outcomeResponses = [];
const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), body });
    if (String(url).endsWith('/consent-sessions')) {
      return new Response(JSON.stringify({ session_id: 'csess_x', session_url: 'https://agentadmit.com/connect/csess_x', expires_at: '2026-09-22T23:00:00.000Z', presence_mode: 'required' }), { status: 201 });
    }
    if (String(url).endsWith('/api/v1/verify')) {
      const next = verifyResponses.shift() ?? { active: false, error: 'invalid_token' };
      return new Response(JSON.stringify(next), { status: 200 });
    }
    if (/\/api\/v1\/audit\/[^/]+\/outcome$/.test(String(url))) {
      const next = outcomeResponses.shift() ?? { status: 201, body: { outcome_row_id: 'out_1', outcome: body.outcome, status_class: body.status_class, chain_seq: 1 } };
      if (next.hang) return new Promise(() => {});
      return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});
after(() => { globalThis.fetch = realFetch; });

async function client() {
  const db = openDb(':memory:'); seed(db);
  const server = buildServer({ db, userId: 'user_fixture' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(ct);
  return c;
}
const textOf = (r) => r.content.map((x) => x.text).join('\n');
const outcomeCalls = () => calls.filter((x) => /\/audit\/[^/]+\/outcome$/.test(x.url));
const granted = (scopes, rowId) => ({ active: true, scopes, user_id: 'user_fixture', connection_id: 'conn_1', ...(rowId ? { audit_row_id: rowId } : {}) });
/** Collect the [agentadmit] lines the server writes to stderr while fn runs
 * (Node's own warnings go through console.error too and are left out). */
async function withStderr(fn) {
  const lines = []; const real = console.error;
  console.error = (...a) => { lines.push(a.join(' ')); };
  try { return { result: await fn(), lines: lines.filter((l) => l.startsWith('[agentadmit]')) }; } finally { console.error = real; }
}

test('no token → the human gets a presence-required consent link, nothing runs', async () => {
  const c = await client();
  const r = await c.callTool({ name: 'list_tables', arguments: {} });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /https:\/\/agentadmit\.com\/connect\/csess_x/);
  const mint = calls.find((x) => x.url.endsWith('/consent-sessions'));
  assert.equal(mint.body.presence, 'required');
  assert.deepEqual(mint.body.recommended_scopes, ['db:read']);
  assert.equal(mint.body.user_id, 'user_fixture');
});

test('granted db:read → list_tables runs and verify carried the exact call', async () => {
  const c = await client();
  verifyResponses = [{ active: true, scopes: ['db:read'], user_id: 'user_fixture', connection_id: 'conn_1', agent_label: 'Test agent' }];
  const r = await c.callTool({ name: 'list_tables', arguments: { agentadmit_token: 'ag_at_fixture' } });
  assert.equal(r.isError, undefined);
  assert.match(textOf(r), /"name": "customers"/);
  const v = calls.filter((x) => x.url.endsWith('/api/v1/verify')).pop().body;
  assert.equal(v.scope_used, 'db:read');
  assert.equal(v.endpoint, '/tools/list_tables');
  assert.equal(v.method, 'TOOL');
  assert.match(v.request_digest, /^sha256:[0-9a-f]{64}$/);
});

test('hosted refusal insufficient_scope → tool error names the missing scope, nothing runs', async () => {
  const c = await client();
  verifyResponses = [{ active: true, error: 'insufficient_scope', granted_scopes: ['db:read'] }];
  const r = await c.callTool({ name: 'insert_row', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers', data: { name: 'X', email: 'x@example.com', plan: 'pro' } } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /insufficient_scope: insert_row needs the "db:write" permission/);
});

test('daily call limit reached → says when it starts again, does not call a new grant the only way', async () => {
  const c = await client();
  verifyResponses = [{ active: true, error: 'bound_exceeded', bound: { level: 'connection', window: 'daily', ceiling: 5 } }];
  const r = await c.callTool({ name: 'list_tables', arguments: { agentadmit_token: 'ag_at_x' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /starts again at 00:00 UTC/);
  assert.doesNotMatch(textOf(r), /Only a new/);
});

test('lifetime call limit reached → names a new connection and no reset time', async () => {
  const c = await client();
  verifyResponses = [{ active: true, error: 'bound_exceeded', bound: { level: 'connection', window: 'lifetime', ceiling: 5 } }];
  const r = await c.callTool({ name: 'list_tables', arguments: { agentadmit_token: 'ag_at_x' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /More calls take a new connection/);
  assert.doesNotMatch(textOf(r), /UTC/);
});

test('call limit reached without a window → states the fact and claims no remedy', async () => {
  const c = await client();
  verifyResponses = [{ active: true, error: 'bound_exceeded' }];
  const r = await c.callTool({ name: 'list_tables', arguments: { agentadmit_token: 'ag_at_x' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /call limit for this connection has been reached/);
  assert.doesNotMatch(textOf(r), /UTC|new connection/);
});

test('confirm-each-time: drop_table stops with the confirmation link and the exact summary', async () => {
  const c = await client();
  verifyResponses = [{ active: true, error: 'confirmation_required', confirmation: { action_session_id: 'asess_1', action_session_url: 'https://agentadmit.com/confirm/action/asess_1', expires_at: '2026-09-22T23:15:00.000Z', scope: 'db:delete', method: 'TOOL', endpoint: '/tools/drop_table', request_digest: 'sha256:abc', summary: 'Drop table customers (6 rows, irreversible)' } }];
  const r = await c.callTool({ name: 'drop_table', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /confirmation_required: "Drop table customers \(6 rows, irreversible\)"/);
  assert.match(textOf(r), /https:\/\/agentadmit\.com\/confirm\/action\/asess_1/);
  assert.match(textOf(r), /action_attestation_id="asess_1"/);
  const v = calls.filter((x) => x.url.endsWith('/api/v1/verify')).pop().body;
  assert.equal(v.action_summary, 'Drop table customers (6 rows, irreversible)');
  // the table is still there
  verifyResponses = [{ active: true, scopes: ['db:read'], user_id: 'user_fixture', connection_id: 'conn_1' }];
  const l = await c.callTool({ name: 'list_tables', arguments: { agentadmit_token: 'ag_at_fixture' } });
  assert.match(textOf(l), /"customers"/);
});

test('the user declined → final answer, no link, nothing runs', async () => {
  const c = await client();
  verifyResponses = [{ active: true, error: 'confirmation_declined', declined: { action_session_id: 'asess_1', hold_until: '2026-09-22T23:15:00.000Z' } }];
  const r = await c.callTool({ name: 'drop_table', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers', action_attestation_id: 'asess_1' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /confirmation_declined: the user declined "Drop table customers \(6 rows, irreversible\)"/);
  assert.doesNotMatch(textOf(r), /confirm\/action/);
});

test('confirmed retry → the attestation rides the verify call and the drop runs', async () => {
  const c = await client();
  verifyResponses = [{ active: true, scopes: ['db:read', 'db:delete'], user_id: 'user_fixture', connection_id: 'conn_1', action_confirmation: { action_session_id: 'asess_1', consumed: true } }];
  const r = await c.callTool({ name: 'drop_table', arguments: { agentadmit_token: 'ag_at_fixture', table: 'orders', action_attestation_id: 'asess_1' } });
  assert.equal(r.isError, undefined);
  assert.match(textOf(r), /"dropped":"orders"/);
  const v = calls.filter((x) => x.url.endsWith('/api/v1/verify')).pop().body;
  assert.equal(v.action_attestation_id, 'asess_1');
});

test('revoked/expired token → asks for a fresh authorization link', async () => {
  const c = await client();
  verifyResponses = [{ active: false, error: 'revoked' }];
  const r = await c.callTool({ name: 'list_tables', arguments: { agentadmit_token: 'ag_at_fixture' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /not_authorized: Token is not active: revoked/);
});

test('run_query refuses anything that is not a read', async () => {
  const c = await client();
  verifyResponses = [{ active: true, scopes: ['db:read'], user_id: 'user_fixture', connection_id: 'conn_1' }];
  const r = await c.callTool({ name: 'run_query', arguments: { agentadmit_token: 'ag_at_fixture', sql: 'DELETE FROM customers' } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /read-only/);
});

test('insert_row stored → reports "executed" for the audit row of that call, no status class', async () => {
  const c = await client();
  const before = outcomeCalls().length;
  verifyResponses = [granted(['db:write'], 'row_ins')];
  const r = await c.callTool({ name: 'insert_row', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers', data: { name: 'X', email: 'x@example.com', plan: 'pro' } } });
  assert.equal(r.isError, undefined);
  assert.match(textOf(r), /"inserted":1/);
  const sent = outcomeCalls().slice(before);
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /\/api\/v1\/audit\/row_ins\/outcome$/);
  assert.deepEqual(sent[0].body, { outcome: 'executed', status_class: null });
});

test('insert_row the database refused → reports "failed", the tool error is the database message', async () => {
  const c = await client();
  const before = outcomeCalls().length;
  verifyResponses = [granted(['db:write'], 'row_bad')];
  const r = await c.callTool({ name: 'insert_row', arguments: { agentadmit_token: 'ag_at_fixture', table: 'no_such_table', data: { name: 'X' } } });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /no such table/);
  const sent = outcomeCalls().slice(before);
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /\/audit\/row_bad\/outcome$/);
  assert.deepEqual(sent[0].body, { outcome: 'failed', status_class: null });
});

test('delete_rows and drop_table after the user confirmed → each reports "executed" once', async () => {
  const c = await client();
  const before = outcomeCalls().length;
  verifyResponses = [granted(['db:delete'], 'row_del')];
  const d = await c.callTool({ name: 'delete_rows', arguments: { agentadmit_token: 'ag_at_fixture', table: 'orders', where: "status = 'refunded'", action_attestation_id: 'asess_2' } });
  assert.equal(d.isError, undefined);
  assert.match(textOf(d), /"deleted":1/);
  verifyResponses = [granted(['db:delete'], 'row_drop')];
  const t = await c.callTool({ name: 'drop_table', arguments: { agentadmit_token: 'ag_at_fixture', table: 'orders', action_attestation_id: 'asess_3' } });
  assert.equal(t.isError, undefined);
  assert.match(textOf(t), /"dropped":"orders"/);
  const sent = outcomeCalls().slice(before);
  assert.deepEqual(sent.map((x) => [x.url.split('/').slice(-2)[0], x.body.outcome]), [['row_del', 'executed'], ['row_drop', 'executed']]);
});

test('read tools report nothing, even when the verify answer carries an audit row id', async () => {
  const c = await client();
  const before = outcomeCalls().length;
  verifyResponses = [granted(['db:read'], 'row_r1'), granted(['db:read'], 'row_r2'), granted(['db:read'], 'row_r3')];
  const tables = await c.callTool({ name: 'list_tables', arguments: { agentadmit_token: 'ag_at_fixture' } });
  assert.equal(tables.isError, undefined);
  assert.match(textOf(tables), /customers/);
  const count = await c.callTool({ name: 'run_query', arguments: { agentadmit_token: 'ag_at_fixture', sql: 'SELECT count(*) AS n FROM customers' } });
  assert.equal(count.isError, undefined);
  assert.match(textOf(count), /"n":\s*\d+/);
  const broken = await c.callTool({ name: 'run_query', arguments: { agentadmit_token: 'ag_at_fixture', sql: 'SELECT * FROM no_such_table' } });
  assert.equal(broken.isError, true);
  assert.match(textOf(broken), /no such table/);
  assert.equal(verifyResponses.length, 0); // all three calls went through the gate
  assert.equal(outcomeCalls().length, before);
});

test('a call the gate refused or stopped for confirmation reports nothing', async () => {
  const c = await client();
  const before = outcomeCalls().length;
  verifyResponses = [{ active: true, error: 'insufficient_scope', granted_scopes: ['db:read'] }];
  const refused = await c.callTool({ name: 'insert_row', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers', data: { name: 'X', email: 'x@example.com', plan: 'pro' } } });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /insufficient_scope/);
  verifyResponses = [{ active: true, error: 'confirmation_required', confirmation: { action_session_id: 'asess_9', action_session_url: 'https://agentadmit.com/confirm/action/asess_9', expires_at: '2026-09-22T23:15:00.000Z', scope: 'db:delete', method: 'TOOL', endpoint: '/tools/drop_table', request_digest: 'sha256:abc', summary: 'Drop table customers (6 rows, irreversible)' } }];
  const held = await c.callTool({ name: 'drop_table', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers' } });
  assert.equal(held.isError, true);
  assert.match(textOf(held), /confirm\/action\/asess_9/);
  assert.equal(outcomeCalls().length, before);
});

test('a refused report (429) never changes the tool answer; it is written to stderr, sent once', async () => {
  const c = await client();
  const before = outcomeCalls().length;
  verifyResponses = [granted(['db:write'], 'row_429')];
  outcomeResponses = [{ status: 429, body: { error: 'rate_limit_exceeded' } }];
  const { result: r, lines } = await withStderr(() => c.callTool({ name: 'insert_row', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers', data: { name: 'Y', email: 'y@example.com', plan: 'pro' } } }));
  assert.equal(r.isError, undefined);
  assert.match(textOf(r), /"inserted":1/);
  assert.equal(outcomeCalls().length, before + 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /outcome "executed" for audit row row_429 was not confirmed as stored: rate_limit_exceeded/);
});

test('a report that gets no answer does not hold the tool answer past the time limit', async () => {
  const { reportToolOutcome } = await import('../src/agentadmit.mjs');
  outcomeResponses = [{ hang: true }];
  const started = Date.now();
  const { result, lines } = await withStderr(() => reportToolOutcome({ audit_row_id: 'row_hang' }, 'executed', { timeoutMs: 50 }));
  assert.equal(result, null);
  assert.ok(Date.now() - started < 2000);
  assert.match(lines[0], /row_hang was not confirmed as stored: no answer within 50 ms/);
});

test('no audit row id on the verify answer → the change still runs, nothing is sent, stderr says why', async () => {
  const c = await client();
  const before = outcomeCalls().length;
  verifyResponses = [granted(['db:write'])];
  const { result: r, lines } = await withStderr(() => c.callTool({ name: 'insert_row', arguments: { agentadmit_token: 'ag_at_fixture', table: 'customers', data: { name: 'Z', email: 'z@example.com', plan: 'pro' } } }));
  assert.equal(r.isError, undefined);
  assert.equal(outcomeCalls().length, before);
  assert.match(lines[0], /not reported: the verify answer carried no audit_row_id/);
});
