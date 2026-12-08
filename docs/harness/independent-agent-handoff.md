# Independent Agent Harness — A-slice repair handoff (post-review)

Integration status: `done-limited` for the standalone local control plane and authorized loopback/fixture model path. The independent [review](../superpowers/evidence/independent-agent-a-review.md) confirmed the final SQLite release fix, normal shutdown, and takeover fencing. No isolated workspace execution, independent retrieval, Windows packaging, or real external provider is claimed. Implementation owner: flash-harness-registry; independent review and integration: Sol.

## Entry points (built artefacts)

| Purpose | Command |
|---|---|
| Create workspace | `node dist/cli/agent.js workspace create --state-dir <private-dir>` → `{"ok":true,"workspaceId":"ws_<24hex>","stateDir":...}` |
| Serve (loopback, standalone) | `node dist/cli/agent.js serve --profile standalone --workspace <id> --state-dir <dir> --host 127.0.0.1 --port 0 --pair-code-file <file> [--provider-config <file>]` → announces `{"event":"listening","url":"http://127.0.0.1:<port>"}` |
| Attach (pair + command) | `node dist/cli/agent.js attach --url <url> --pair-code-file <file> [--goal <text>] [--message <text>] [--exit]` |
| Read-only isolation self-check | `node dist/cli/agent.js doctor [--isolation-config <trusted-local-file>]` |
| npm script | `npm run agent -- <subcommand>…` |

Operator security settings: `--owner-stale-ms` (heartbeat takeover window, default 15000),
`--session-ttl-ms` (paired credential lifetime), `--drain-timeout-ms` (bounded shutdown drain).
These are authorization/resource settings, not test bypasses.

HTTP (all under `/api/agent/v1/`, loopback only): `POST /pair` (single use, TTL, code from file,
never argv), `GET /capabilities`, `GET /sessions`, `GET /operations/:requestId[?sessionId=…]`,
`GET /events?after=<seq>` (SSE; bounded 60 s, ends at token expiry, owner loss or shutdown),
`POST /commands`. Unauthenticated control routes answer `401 {"ok":false,"code":"unauthorized"}`.

Credential kinds are bound at issuance:
- CLI/non-browser pair → bearer token only.
- Browser pair requires `Origin === announced URL`, returns **no bearer token**, sets an HttpOnly
  SameSite=Strict cookie plus a CSRF value. Cookie writes require same-origin + `x-csrf-token`;
  cookie reads require only the cookie. A cookie secret cannot authenticate as bearer and a bearer
  secret cannot authenticate as cookie. Malformed cookies are a stable 401.
- `GET /operations/:requestId` without a session is `409 operation-ambiguous` when the same ID
  exists in more than one session; `?sessionId=` selects one.

## B0 · read-only Linux isolation capability probe

`src/adapters/workspace/linux-capabilities.ts` adds `probeLinuxIsolation()` and the `agent doctor`
self-check. It reads only an operator-provided trusted declaration; it never spawns a project or
host command, imports project code, opens sockets, installs/downloads, modifies the host, writes
state or registers a tool. Required checks cover Linux platform, trusted config, isolation
primitives, read-only/immutable toolchain, closed communication, resource limits and whole-tree
reclamation.

The probe keeps dependency evidence separate from proof:

- `prerequisites-present` = declaration lists every required primitive;
- `proof: none`, `verification.g1/g2: not-run` always;
- `exec.registered/available: false` always, reason `isolation-backend-unavailable`.

The CLI output contains no config path, env values, host names or raw errors. Missing/invalid
config is a stable unavailable report, not a clean/available claim. The trusted loader is
fail-closed: Linux-only, one `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` fd, fstat regular/permission/size
check, 16 KiB byte cap with limit+1 read, raw `..` rejection before normalization, open of the
validated normalized path, no symlink ancestors, no group/other-writable or untrusted-UID
ancestors, and fixed `isolation-config-invalid` for FIFO/device/directory/symlink/growth/untrusted
paths. See
[b0-isolation-capability-probe.md](b0-isolation-capability-probe.md).

`tests/harness/isolation-fixtures.ts` is the reusable B1/B2 sentinel fixture: per-run temporary
host/sibling/control/env canaries, `assertNoSentinel`, and deterministic temp cleanup. Its contract
is [b1-b2-acceptance-fixture.md](b1-b2-acceptance-fixture.md). [B1](b1-managed-volume.md) has a limited local managed volume; [B2](b2-fixed-canary.md) has a fixed trusted canary and admission-only protocol. Full isolation and general `exec` remain unimplemented.

## Command persistence and receipts

Envelope: `{requestId, command, payload, expectedRevision?}`; commands `session.open, goal.set,
goal.revise, pause, resume, cancel, message, shutdown`. Every payload is validated by a
command-specific **strict** schema (unknown fields, arrays, wrong types rejected before any write
or transport).

- Scope remains `operator/workspace/session`; the primary key remains `scopeKey + requestId`.
- `request_hash` is `SHA-256` over canonical normalized semantics plus identity
  (`operatorId, workspaceId, command, normalized payload, expectedRevision`). Key order is
  canonicalized; any semantic change conflicts (HTTP 409); the hash is stored as lowercase hex,
  never as plaintext.
- A same-ID/same-semantics replay returns the settled receipt without re-running the command,
  re-reading the network or re-emitting the first answer. Reordered JSON keys replay; changed
  fields conflict.
- Durable receipts contain only allow-listed metadata/stable codes. Model answers, prompts, tool
  content and goal text are **not** copied into `result_json` or events. The first successful HTTP
  response may include the bounded ordinary answer; it is explicitly ephemeral. A replay/GET/SSE
  never contains it.
- Goal text remains the one deliberately durable operator target field (`harness_goals.text`),
  kept separate from the generic transcript/receipt.
- A `pending` operation can only be resolved to `unknown` by the **current** owner; an old
  process cannot overwrite it.
- `goal.set/revise`, `pause/resume/cancel`, `session.open` and their receipt settle inside one
  SQLite transaction with an owner-conditioned CAS. A receipt-write failure cannot turn an
  already-committed goal change into a false `rejected`; it becomes `unknown`.
- Sync goal mutations abort an active model turn only **after** the durable fence succeeds.
  Invalid revision, wrong session or malformed payload never cancels valid in-flight work.

## Tool registry (`src/harness/core/tool-registry.ts`)

- One frozen descriptor (`internalId`, `wireName`, `description`, `inputSchema`, `handler`) feeds
  both `definitions()` and `dispatch()`.
- Internal ids are unique and never model-visible; wire names must match `^[a-zA-Z0-9_-]{1,64}$`
  (`agent.get_status` → `agent_get_status`). Duplicate internal id/wire or any invalid batch entry
  registers nothing.
- Only `z.object({}).strict()` is supported; arbitrary JSON Schema and wrappers are rejected.
  Exact-object validation rejects null/arrays/unknown fields before the handler.
- Dispatch only by canonical wire name; pre-aborted signal means no handler call; abort during the
  handler yields `dispatch/aborted` even if it later resolves. Handler exceptions become
  `dispatch/handler-failed` with no raw text. Definitions are frozen and cannot mutate policy or
  future schemas. The registry makes no authorization/receipt/effect claims.
- `agent_get_status` is built per session with a handler that returns only that session's goal
  metadata and stable capabilities; it never reads another session's goals or workspace-wide data.

## Provider disclosure grant

Local trusted config file only (`--provider-config`): `{baseURL, model, keyRef, allowModelNetwork,
disclosureGrant:{grantId, workspaceId, sessionId, endpoint, model, dataCategories, maxRequests, expiresAt}}`.
`grantId` is the explicit locally signed authorization identity; grant semantics
(workspace/session/endpoint/model/sorted categories/maxRequests/expiresAt) are hashed into a stable
semantic fingerprint. JSON key order and key rotation do not create budget; a new explicit `grantId`
does. Reusing an existing `grantId` with changed semantics is rejected at startup with
`model-grant-identity-mismatch`.
Plain HTTP is accepted only for explicit numeric loopback (`127.0.0.1`, `::1`); all other
production endpoints must be HTTPS. Key is read from `keyRef` and only sent as `authorization` to
`<baseURL>/chat/completions`; redirects are never followed.

The grant is verified before **every** attempt against the categories actually assembled, and one
request is atomically reserved against the durable `harness_grants` row (owner-conditioned,
`used < maxRequests`) **before** transport. The reservation is never refunded because an aborted or
failed transport may already have sent bytes. Only grant identity/count metadata is stored — never
key material, prompts or answers. This makes a consumed budget survive restart and owner takeover
under the same `grantId` and semantics:
- `goal` — current goal text;
- `message` — current user message;
- `history` — any prior assistant/tool units (bounded by complete units and 64 KiB);
- `status` — only when `agent_get_status` actually returned session-scoped status.

Missing current-category authorization produces zero transport calls for that round. If a later
round requires a category that is not granted, it is blocked before transport — already-sent bytes
are not claimed to be retractable and no next round is sent. History is bound to
`goalId/revision/generation`; a goal revision, pause/resume generation change or cancel discards
prior history from the next assembly. Provider error bodies and raw messages never reach receipts,
SSE, stderr or diagnostics. Request deadline is bounded (default 30 s) with a fixed
`model-deadline` code; response bytes are capped at 1 MiB.

`message` runs at most two model rounds (one tool round + final answer); more emits
`model-max-turns`. Tool results are data and never grant permissions.

## Owner lease and shutdown

- Workspace ownership is a DB-backed lease acquired with an immediate transaction. A live owner
  (recent heartbeat) cannot be replaced; a stopped/stale owner is reclaimable only after the
  configured window.
- `runtime.close` releases the lease only while this exact boot still owns it, then always closes
  the local DB. A real release failure is not swallowed: the DB still closes, the failure propagates
  to the shutdown settle path, and the process terminal is `shutdown-settle-failed` with exit 1.
  Lost/taken-over ownership skips the release, and the release SQL is boot-bound, so an old process
  can never clear a new owner's live lease. The accepted shutdown receipt remains completed; it is
  never rolled back or called clean after a failed release.
- Every operation begin/finish, goal/session write and event append is owner-conditioned in SQL.
  The old owner re-checks boot on admission, before/after every await, before history append and
  before exposing success; on loss it aborts the active turn, stops admission and cannot settle or
  emit a second round. A new owner resolves leftover `pending` to `unknown`.
- Shutdown is bounded: reject new requests, revoke tokens, end SSE, abort the active turn, drain
  with a deadline, close the server, then release the owner and close the store.
- Receipt acceptance and cleanup terminal state are separate. The command/HTTP receipt only says
  `shuttingDown`; after bounded cleanup the CLI emits one process-level
  `{"event":"shutdown","clean":true|false,...}` and exits 0 only when clean. Failures use fixed
  codes: `shutdown-drain-timeout`, `shutdown-close-failed`, `shutdown-settle-failed`; raw
  exceptions are never printed. This path is shared by a real shutdown command and SIGTERM.
- Only a newly completed shutdown by the current owner stops the server. A replayed shutdown
  receipt is inert and a new process remains alive.

## Persistence

Independent SQLite (`<state-dir>/harness.sqlite`, WAL) with its own tables
(`harness_workspaces`, `harness_sessions`, `harness_goals`, `harness_operations`,
`harness_grants`, `harness_events`). `harness_grants` stores only grant id, scope, endpoint/model,
sorted categories, max/expiry, semantic hash and used count. No raw prompt, provider payload, key,
pairing code or token is stored; the only durable user content is the explicitly authorized goal
text. Credentials are process-memory
only and must be re-paired after restart.

## Repair RED evidence (temporary mutations, then restored)

Each review blocker was reproduced by temporarily disabling the relevant guard and observing the
targeted suite fail through the real built CLI / loopback fixture, then restoring the guard and
re-running green:

- plaintext `canonicalJson` request hash and a persisted message answer → persistence test failed
- ignored grant category loop → missing `message`/`status`/`history` tests failed
- removed owner check in the post-transport fence → two-process SIGSTOP takeover test failed
- shutdown close on replayed receipt → shutdown-replay test failed
- ignored credential kind on bearer lookup → cookie-vs-bearer test failed
- first-row operation lookup instead of ambiguity → ambiguity test failed
- abort-before-CAS on `goal.revise` → invalid-revision non-cancellation test failed
- removed durable budget cap / SQL `used < max` → cross-restart budget test failed
- ignored grant semantic identity → widened-grant test failed
- terminal result always `clean: true` → unclean drain/settle tests failed
- swallowed `releaseOwner` failure → real DB-trigger release test failed (clean instead of settle-failed)
- unguarded/unbound release → takeover lease-preservation test failed
- B0 probe claimed exec availability with prerequisites → capability test failed
- B0 doctor emitted the config path → doctor leakage test failed
- removed the 16 KiB/sentinel read gate → real-CLI over-limit test failed
- followed symlinks/ancestors → real-CLI final/ancestor symlink tests failed
- allowed raw `..` before normalization → real-CLI symlink+`..` control test failed

The final suite below is green; the mutations are not present in the tree.

## Verification (Node 22.23.4, single worker)

```
export PATH=/home/orca/.local/node-v22.23.4-linux-x64/bin:$PATH
npm run build
npx tsc --noEmit -p tsconfig.json
npx vitest run --config vitest.config.ts --maxWorkers=1 --minWorkers=1 \
  tests/unit/harness-tool-registry.test.ts tests/unit/harness-dependencies.test.ts \
  tests/unit/harness-provider.test.ts tests/unit/harness-runtime-unknown.test.ts \
  tests/unit/harness-grant-store.test.ts tests/unit/harness-linux-capabilities.test.ts \
  tests/unit/harness-isolation-fixtures.test.ts \
  tests/integration/harness-core-cli.test.ts tests/integration/harness-compatible-http.test.ts \
  tests/integration/harness-owner-fence.test.ts tests/integration/harness-grant-budget.test.ts \
  tests/integration/harness-shutdown-terminal.test.ts tests/integration/harness-isolation-doctor.test.ts
```

Current local result: **13 files, 58 tests passed**; full-repo `tsc --noEmit` exits 0 and
`npm run build` exits 0 (Node 22.23.4). Witnesses include built CLI child processes,
a second `serve` process on the same DB, SIGSTOP/SIGCONT fencing of only the recorded test child,
independent read-only SQLite/WAL inspection, loopback provider request counters/holds, SSE bytes,
credential-kind probes, shutdown-with-stalled-provider evidence, a real SQLite release trigger,
normal lease release, takeover lease preservation, and read-only doctor output with no env/path
leakage. B0 probe pass is explicitly not G1/G2 acceptance and exec remains unregistered.

## Not done / limitations

- `exec` is `unavailable` (`isolation-backend-unavailable`); no filesystem tools, no sandbox, no
  `fs.read/fs.patch/exec.run`, no workspace import/export, no durable effect ledger/volume commit.
- Compatible provider is non-streaming, plain JSON, no retry loop (every attempt is re-authorized),
  no online API. Response cap 1 MiB.
- Pairing/tokens are process-memory only; restart requires a new pair code. SSE uses `?after=`;
  no `Last-Event-ID` parsing. Events are bounded diagnostics, not receipts.
- The model's first ordinary answer is ephemeral by contract; only the durable goal target is
  intentionally stored. A crash between a published answer and receipt replay yields `unknown` if
  proof is unavailable.
- Windows packaging of the harness is not started; `better-sqlite3` requires a matching Node ABI.
- This handoff does not claim Sol acceptance or merged status.

## Forward hooks (Goal rev20, not implemented)

`search → entry/chunk read` neutral tools must register through the same descriptor registry
(non-empty input schema support will be a deliberate reviewed extension). Knowledge context
assembly must add permission/version filters, budget/dedup/citation, retrieval off by default,
user-toggleable keyword recall, optional local vector/hybrid behind a separate capability flag,
and remote embedding behind its own grant. No vector capability is implemented or claimed.
