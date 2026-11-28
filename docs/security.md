# Security, Sandboxing & Governance

StateScript treats security as a **language + WASM boundary + durable record** problem, combining strict WebAssembly capability isolation with tamper-evident governance primitives inspired by `deftai/duran`.

---

## 1. Execution Sandboxing & Object Capabilities (OCap)

### Zero Ambient Authority
A compiled StateScript `.wasm` module has **no** ambient access to filesystem, network, clock, randomness, environment variables, or subprocesses. Every external interaction enters through explicitly declared `use` capabilities.

### Capability Attenuation on `invoke`
Parents can narrow (attenuate) capabilities passed to child machines or third-party `.wasm` plugins:

```js
invoke reviewer = DocChecker(pr_id) with {
  fs:  fs.readonly("docs/**"),                 // symlink-jailed, read-only
  web: web.allow(["https://api.github.com/**"]),
  sh:  none
}
```
- The host `fs` adapter enforces canonical path confinement (`openat2`-style symlink traversal protection).
- A child module can never escalate beyond the attenuated handles it received.

### Compile-Time Capability Manifest (Supply-Chain Guard)
Because capabilities, static `` $`cmd` `` binaries, and write effects are known at compile time, the compiler embeds a read-only **capability manifest** in a WASM custom section:

```json
{
  "capabilities": { "fs": ["read", "edit"], "git": ["read"], "sh": ["npm", "rg"] },
  "writes": true
}
```
Hosts verify the manifest (and optional module signature) **before instantiation**, if an updated module suddenly requests `web` or `sh`, execution fails closed before a single instruction runs.

### Control-Plane Immutability
Following Duran's principle (**"agents build *on* it, not *into* it"**), the StateScript host runtime, policy files, journals, and snapshot stores are always outside agent-writable `fs` roots. Unlike post-hoc git diff hooks that detect forbidden writes *after* they happen, StateScript enforces write boundaries **before** disk mutation via WASM capabilities and `transact`/`sandbox` CoW overlays.

---

## 2. Secrets, Provenance & Anti-Prompt-Injection

### Opaque `secret` Handles (Zero Exfiltration)
```js
secret gh_token = host.secret("GITHUB_TOKEN")
web.request("https://api.github.com/repos/...", { auth: gh_token })
```
- Cannot be printed, concatenated, returned to LLM context, written to disk, or persisted in snapshots.
- Only accepted by policy-authorized capability sinks (e.g., `web.request` to allowlisted domains).

### Provenance / Taint Tracking & Explicit `validate`
- Heavy host-backed handles (`fs.read`, `web.fetch`, `sh.exec`) carry automatic provenance tags (`trusted` vs. `untrusted(source)`) preserved across `|` pipe transforms.
- Policy rules prevent untrusted data from flowing into `$` command names, `fs.write` paths, or outbound `web.post` bodies unless explicitly narrowed through a **`validate(val, abnf_or_schema)`** gate or approved.
- **Context quarantine:** Untrusted blobs stay inside host memory and can be processed by pure code or zero-write `llm.ask` calls without leaking raw prompt injections into a privileged orchestrator's context.

### SSRF & Egress Defenses in `web`
- Private, loopback, and link-local IP ranges (`127.0.0.0/8`, `10.0.0.0/8`, `169.254.169.254`, `::1`, etc.) are blocked by default **after DNS resolution and on every HTTP redirect hop** (mitigating IMDS theft, redirect SSRF, and DNS rebinding).
- Separate policy permissions for read-only `GET`/`HEAD` vs. mutating `POST`/`PUT`/`DELETE` to curb data exfiltration.

---

## 3. Tamper-Evident Durability & Replay Safety

### Hash-Chained Append-Only Journal + External Anchors
Every accepted transition **and every refused move** is recorded before acting in an append-only journal where each entry carries a **SHA-256 hash over its RFC 8785 canonical JSON** linking to `prev_hash`.
- Periodic **external anchors** (stored in git commits, signed checkpoints, or external logs) catch tail truncation, whole-stream rewrites, and cross-stream reordering.

### Signed, Anti-Rollback Snapshots & `sealed` Fields
- Snapshots are authenticated with HMAC/Ed25519 over `(wasm_hash, run_id, transition_seq, snapshot_bytes)` with strictly monotonic `transition_seq`, preventing state-skipping (e.g., forging `state deploying`) and rollback replay attacks.
- **`sealed var`:** Encrypted at rest inside persisted snapshots and automatically redacted from transition audit logs and agent receipts.

### Automatic Effect Idempotency Keys
When an external host call (`web.post`, `git.commit`, `sh.exec`) is cut off before its completion is recorded, crash recovery replays it with the **same deterministic `idempotency_key = hash(run_id, transition_seq, call_idx)`** so downstream services can deduplicate safely.

---

## 4. Team Governance, Authority & Multi-Agent Safety

### Graduated Authority Policies & Separation of Duties
Transitions can carry declarative sign-off requirements (autonomous → guided → supervised → regulated):

```js
state review(sha: str) {
  on approve require {
    quorum: 2,
    distinct_from: author,         // separation of duties (ReBAC)
    proof: ssh_or_touchid,         // cryptographic signer verification
    bind: sha,                     // content-bound: invalidated if sha changes
    max_age: 24h
  } -> deploying(sha)
}
```
- **Content-bound approvals:** Signatures bind to the exact artifact/commit hash, any subsequent edit automatically invalidates prior sign-offs.
- **Separation of duties:** The author/agent who produced the change cannot approve it unless policy explicitly permits self-approval.

### Actionable Refusals ("A 'No' Is Never a Dead End")
When an event or tool call is refused (illegal state transition, missing sign-off, or policy denial):
1. The refusal is **appended to the journal** for auditability.
2. The caller receives a structured explanation containing **why** it was refused and **which moves or approvals are currently allowed**, allowing agents to recover cleanly instead of looping blindly.

### Rule Strength Gradation (`off | watch | advise | block`)
Every security, taint, and governance policy rule supports four enforcement levels:
- **`off`**: disabled
- **`watch`**: log/meter silently in telemetry
- **`advise`**: warn the agent/caller without blocking
- **`block`**: hard fail closed

This lets teams adopt strict policies incrementally without breaking existing workflows.

### Fencing-Token Reservations (Multi-Agent Locking)
Shared resources (stories, worktrees, deploy locks) use a standard `Reserve` statechart providing leases with:
- Automatic renewal on use + idle timeout + hard max age.
- **Monotonic fencing tokens** (ticket numbers) so a stale session waking up after its lease expired is rejected at the write boundary.
- Audited takeover requiring the new caller to name the current holder and confirm.

---

## 5. Resource, Cost & Protocol Hardening

- **Hard WASM `within` budgets:** Deterministically enforced instruction fuel, wall-clock timeout, call counts, and LLM/API cost ceilings, firing `on budget_exceeded(kind)` cleanly instead of hanging or overspending.
- **Bounded protocol decoding:** Every `frame` and `abnf` parser enforces explicit `max_bytes`, nesting depth limits, and linear-time ($O(n)$) execution (zero ReDoS, Slowloris, or memory-bomb vectors).
- **Constant-time `crypto` capability:** Built-in `crypto.eq` for MAC/token verification and CSPRNG via `use crypto` (swappable for a deterministic seeded mock under `statescript sim`).
