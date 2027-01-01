# Demo Database MCP: an MCP server protected by AgentAdmit

A small database MCP server (stdio) that shows what user-mediated authorization looks like in practice. It is the "Database Query MCP Server" example from the [AgentAdmit MCP Operator Guide](https://agentadmit.com/docs/mcp-guide), running for real against the hosted service on a test key.

What the user gets that a raw MCP server cannot give them:

- **The grant starts with the human.** With no token, every tool answers with a hosted authorization link. The user opens it, picks which permissions this agent gets (`db:read`, `db:write`, `db:delete`) and for how long, and confirms with a passkey, which is the user's step and not the agent's.
- **Every call is verified.** Each tool call is checked against the hosted service with the exact tool, arguments digest, and a plain-language summary. Revoke the connection and the next call is refused. Each permitted call is recorded under the connection the user authorized.
- **Destructive tools confirm each time.** `drop_table` and `delete_rows` stop until the user confirms exactly that call with a passkey on a hosted page, or declines it. A decline is a final answer: the agent is told, no new link is minted, and the same action stays refused until the request window ends.

## Run it

```bash
npm install --ignore-scripts
cp agentadmit.example.yaml agentadmit.yaml   # paste your app's aa_test_ key from the AgentAdmit dashboard
npm run register-scopes                       # registers db:read / db:write / db:delete (confirm each time)
npm run seed                                  # creates demo.db with a few customers and orders
```

Add it to your MCP client (Claude Code shown):

```bash
claude mcp add demo-database-mcp -- node /path/to/agentadmit-mcp-showcase/src/server.mjs
```

Then ask the agent to list the tables. It will hand you a link. The rest is the demo.

## Tools

| Tool | Scope | Human gate |
|---|---|---|
| `list_tables` | `db:read` | grant |
| `run_query` (read-only SQL) | `db:read` | grant |
| `insert_row` | `db:write` | grant |
| `delete_rows` | `db:delete` | grant + confirm each call |
| `drop_table` | `db:delete` | grant + confirm each call |

Every tool accepts `agentadmit_token` (the STDIO pattern from the guide) and, on a retry after a confirmation, `action_attestation_id`.

## Outcome reports

AgentAdmit records that a call was allowed. It does not see what the database did next, so the three tools that change something (`insert_row`, `delete_rows`, `drop_table`) report it: after the statement ran, the server sends one report for that call's audit row, `executed` when the statement returned and `failed` when it threw an error. The report is stored as a row of its own beside the call, in the same hash-chained log. `list_tables` and `run_query` report nothing, and neither does a call that was refused or is waiting for a confirmation.

A report is sent once and waits at most 5 seconds. If it is refused or gets no answer, the tool's answer stays the same and the server writes a line to stderr. The code is `reportToolOutcome` in `src/agentadmit.mjs` and `runChange` in `src/server.mjs`.

## What this does not claim

The gate is at the MCP layer: consent, scopes, per-call confirmation, decline, revocation, attribution. The database itself still trusts the server process; that is true of every MCP server. An outcome row is what this server reported about its own work, not proof that the change happened. Evidence is tamper-evident, never tamper-proof.

## Tests

```bash
npm test
```

The tests run the server in-process with an in-memory MCP client and a mocked hosted service, covering: no token → link; granted read → runs; missing scope → refused; confirm-each-time → link with the exact summary; declined → final answer; confirmed retry → runs; revoked → re-authorize; read-only SQL guard; outcome reports (stored, refused by the database, none for reads or refused calls, a report that is refused or gets no answer).

MIT.
