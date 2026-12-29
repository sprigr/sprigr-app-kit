# Write protection: confirmation, approval, undo

A marketplace app tool can mutate anything it has scopes for. The platform gives you three tiers of protection, and they are not substitutes for each other. This page says which to use where, and how the SDK helpers fit. Platform decisions: sprigr-team 0009 (confirmation policy and `_approval`), 0011 (`_undo`), 0012 (approval grants are stored and replayed).

| Tier | Mechanism | Who attests | What it buys |
| --- | --- | --- | --- |
| T1 Confirmation policy | manifest `tools[].confirmation` | the model sets `confirm: true` | a reviewable declaration and an audit trail. Measured on staging: the model pre-confirms from the user's own request, so on its own this stops nothing |
| T2 Approval | handler returns `_approval` instead of writing; re-dispatched with `_approval_granted` after a tap | a human, via the platform's decision card | the only real control. Autonomous runs (schedules, workflow steps, delegations) get no write and no card, unless a workflow step carries a standing approval and your envelope states a `count` within its cap, or the envelope says `unattended: 'proceed'`; grants expire in 15 minutes |
| T3 Undo | handler returns `_undo` beside a successful write; manifest `undo.reverse_tool` names an `internal: true` tool | platform mints a single-use 7-day token | a reversal after the write landed |

Plus one app-side pattern: **archive-first**. Where the vendor has a real archived state, a `delete_*` refuses without `force: true` and offers the archive. Same id, real restore, no fidelity caveat. Prefer it to a journal.

## Which tools get which tier

- Every write that is destructive, moves money, or notifies someone: **T1 with `irreversible: true`**, and **T2**.
- Every other write that a person will reconcile against (ledger entries, account settings): **T1 `always`**.
- Bulk writes whose risk is proportional to batch size: **T1 `when: { count, atLeast }`** on a real array. Never threshold a money field: a numeric string never trips.
- Routine record keeping (contacts, items, notes): ungated, but listed explicitly as ungated so the choice is reviewable.
- Writes you can read back before overwriting or recreate from a copy: **T3**, with honest `fidelity`.
- **Never T3 for money or messages.** There is no un-charge, and an agent that sees an undo affordance will offer it.

## T1: declare the policy beside the code

For a dispatcher tool (one tool, many actions), keep the policy in TypeScript next to the action registry, emit it into `sprigr-app.json` with a `gen:` script, and let a test prove coverage:

```ts
// src/handlers/actions/confirmation-policy.ts
import { buildConfirmationPolicy } from '@sprigr/apps-app-sdk';

export const UNGATED_WRITES = ['create_contact', 'update_contact'] as const;

export const policy = buildConfirmationPolicy({
  irreversible: {
    void_invoice: 'Void invoice {input.id}, which Xero cannot un-void',
    email_invoice: 'Email invoice {input.id} to the customer',
  },
  always: {
    create_payment: 'Record a payment of {input.amount} against invoice {input.invoice_id}',
  },
  rules: {
    authorise_invoices: { when: { count: 'input.invoice_ids', atLeast: 10 }, describe: 'Authorise {input.invoice_ids.length} invoices' },
  },
});
```

```ts
// __tests__/confirmation-policy.test.ts
import { checkConfirmationPolicy } from '@sprigr/apps-app-sdk';
it('every write is gated or knowingly exempt, and every placeholder resolves', () => {
  expect(checkConfirmationPolicy({
    policy,
    registry: ACTIONS.keys(),
    ungated: UNGATED_WRITES,
    requiredInput: (a) => ACTIONS.get(a)?.requiredInput,
  })).toEqual([]);
});
```

Two traps the checker catches, both silent on the platform: a placeholder not dotted through `input.` on a `{ action, input }` tool renders as "(unset)" on the card; a rule keyed on a misspelled action gates nothing.

For flat tools (one tool, one job) the policy is a tool-level rule per tool name. Keep those in the same TypeScript module and let the `gen:` script write them with `applyConfirmationPolicies`, which also retires the two mechanisms a policy supersedes: the legacy `confirmation_required: true` flag (sugar for `{ always: true }` with no `describe`) and any app-declared `confirm` input (the platform injects its own top-level `confirm` wherever a policy is present):

```ts
// scripts/gen-confirmation-manifest.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { applyConfirmationPolicies, serializeManifest, type ManifestLike } from '@sprigr/apps-app-sdk';
import { CONFIRMATION_RULES } from '../src/handlers/confirmation-policy';

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ManifestLike;
applyConfirmationPolicies(manifest, { policies: CONFIRMATION_RULES });   // throws on a tool name the manifest lacks
writeFileSync(MANIFEST_PATH, serializeManifest(manifest));
```

```ts
// __tests__/confirmation-policy.test.ts
import { manifestIsFresh, checkConfirmationPolicy } from '@sprigr/apps-app-sdk';
it('the committed manifest is a fresh generation', () => {
  expect(manifestIsFresh(manifest, { policies: CONFIRMATION_RULES })).toBe(true);
});
it('every rule is live and every placeholder is a required input', () => {
  expect(checkConfirmationPolicy({
    policy: { actions: { ...CONFIRMATION_RULES } },   // tool-level rules, checked as if actions on one dispatcher
    registry: manifest.tools.map((t) => t.name),
    writePrefixes: [],                                 // or the app's verb list, with `ungated` for the deliberate exemptions
    nestedUnderInput: false,
    requiredInput: (name) => requiredOf(name),
  })).toEqual([]);
});
```

Pass `dispatch` alongside `policies` to write a dispatcher's `dispatch` block in the same pass.

When the registry carries no destructive flag, derive the policy from the verb prefixes instead of keeping a list that drifts:

```ts
import { deriveConfirmationPolicy, commonDestructiveVerbs } from '@sprigr/apps-app-sdk';
const { policy, ungated, unmatched } = deriveConfirmationPolicy(ACTIONS.keys(), {
  rules: commonDestructiveVerbs('in ServiceM8'),      // delete_/void_/refund_/cancel_ irreversible; archive_/remove_/unassign_ plain
  exempt: ['delete_draft_note'],                       // matched but knowingly ungated; comes back in `ungated`
  overrides: { void_invoice: { always: true, irreversible: true, describe: 'Void invoice {input.id}' } },
});
```

`unmatched` is every action the table did not classify; feed the write-shaped ones to the checker as `ungated` so a new verb cannot slip through unclassified.

## T2: `requireApproval`

```ts
import { requireApproval, set, type ApprovalSpec } from '@sprigr/apps-app-sdk';

const SPECS: Record<string, ApprovalSpec<MyEnv>> = {
  acme_delete_thing: {
    keys: ['thing_id', 'id'],
    describe: (target, _args, connection) => ({
      question: `Permanently delete thing ${target} on ${connection}?`,
      header: 'Acme',
      summary: 'Cannot be undone. Acme never reissues the id.',
    }),
    undo: {                                   // only if a copy can be rebuilt
      resource: 'thing',
      fidelity: 'recreated',
      capture: (pinnedEnv, id) => getThing(pinnedEnv, id),
      describe: (before, id) => `thing "${before.name ?? id}"`,
      warning: () => 'Reversing creates a NEW thing under a new id; the old id stays broken.',
    },
  },
  acme_add_tags: {
    keys: ['id'],
    describe: (target) => ({ question: `Add tags to ${target}?`, header: 'Acme' }),
    hash: (args) => [set(args.tags)],         // order-insensitive identity
  },
};

Object.assign(registry, requireApproval(registry, SPECS, {
  scope: 'acme-undo',
  resolveConnection: async (env, args) => resolveAccount(env, args),   // canonical, from the install
  pinEnv: (env, account) => withAccount(env, account),
  describeTarget: (pinnedEnv, id) => labelFor(pinnedEnv, id),           // falls back to the id
  journal: (env) => createUndoJournal({ db: env.DB, table: 'acme_undo_journal', scope: 'acme-undo' }),
  stampConnection: (result, account) => ({ ...(result as object), account }),
}));
```

What the wrapper guarantees:

- The **connection is resolved and pinned inside the wrapper**, before the label lookup, the hash and the capture. An approval gate that sits outside the app's own pin sees the install's default connection and gets all three wrong. Shopify shipped exactly that.
- The **grant hash covers the payload by default** (0.23.0, sprigr-apps#2605). A spec with no `hash` hashes the target id, the resolved connection, and a canonical form of every other argument except the `keys` fields, `confirm` / `_approval_granted`, the platform-stamped `actor` / `caller` / `_write_key` / `_home` / `_approval_granted_hash` (0.56.0, #274: the platform replays an approved call on a later turn, so these differ from the asking pass), and the gate's `connectionArgs`. Before, a hash-less refund hashed the same for 10.00 and 250.00, so a tap on one could be spent on the other. Declare `connectionArgs: ['store']` (or whatever argument only picks the connection) on the gate, or a retry that drops it moves the hash and asks again. Give a spec its own `hash` when the default is too strict (an order-insensitive set via `set()`, a free-text field the model rewords), or `hash: () => []` when the id and connection really are the whole operation.
- The **hash is `rawId + connection + your extra parts`** (or the default payload parts above when the spec has no `hash`), so a tap survives the model dropping `store` on the retry as long as `store` is in `connectionArgs`. Never put `confirm` in it.
- On the granted pass it **captures before the write, mints only after the write reported `ok`**, and never returns `_undo` when the capture or the journal failed. A failed capture does not fail the write.
- A spec naming a tool absent from the registry **throws at build time** rather than silently ungating a rename.

### Show the thing being sent: `preview`

A card made only of `question` and `summary` cannot show an email properly: the summary ends up as one squashed paragraph with no layout, links or formatting. For any tool that sends something to a person (an email, an SMS, an invoice email, a calendar invite), add a `preview` to what `describe` returns:

```ts
describe: (_target, a, mailbox) => ({
  question: `Send an email to ${String(a.to)}: "${String(a.subject)}"?`,
  header: 'Outlook',
  summary: approvalPreview(a.body),          // keep it: older platforms show this
  preview: emailPreview({ from: { value: mailbox }, to: 'to', cc: 'cc', bcc: 'bcc',
                          subject: 'subject', body: 'body', attachments: 'attachments' }),
}),
```

Every string slot is the **name of one of your tool's arguments** (or a dotted path such as `input.body` inside a dispatcher). The platform reads the values from the exact arguments it replays on the tap, never from your preview, so the card cannot show one email while another goes out (sprigr-team decision 0216). Bind the argument you actually send. A slot that is not an argument (the sending mailbox, a recipient read from a ticket) is a stated `{ value }`, and the card marks it. The body can never be a stated value.

The card shows a From/To/Cc/Subject header, the body rendered as it will look (sanitised, no scripts, no remote images, links listed in full with tracking flagged and never opened), attachments and fact tags. An `email` or `sms` preview names the approve button "Send". Builders: `emailPreview`, `smsPreview`, `fieldsPreview('document' | 'calendar' | 'fields', rows)`. A preview the platform cannot resolve falls back to `question` and `summary`.

If your mail API always sends the body as HTML (Outlook's `contentType: 'HTML'`, Gmail's `text/html`), pass the body through `emailBodyHtml(body)` before sending, and declare `emailPreview({ ..., bodyFormat: 'auto' })`. An agent often writes plain text, and rendered as HTML its line breaks collapse into one line. `emailBodyHtml` returns a body that already has HTML markup unchanged and turns plain text into paragraphs and `<br>` breaks, escaped. `bodyFormat: 'auto'` tells the card to apply the same `hasHtmlMarkup` test, so a plain-text body shows as the text it will arrive as. Leave the format at 'html' if the tool does not convert, because then the lines really do collapse in the sent email.

### One connection rule per spec, not per gate

`resolveConnection`, `describeTarget` and `stampConnection` on the gate are **defaults**. A spec that reaches its connection by another rule overrides them for itself:

```ts
const SPECS: Record<string, ApprovalSpec<AcmeState, AcmeEnv>> = {
  acme_delete_object: {
    keys: ['object_id'],
    // This write addresses a global object id on a path that carries no
    // account, so there is no account to name. '' is the honest answer.
    resolveConnection: async () => '',
    describeTarget: async (_pinned, id) => `object ${id}`,
    describe: (target, _args, account) => ({
      question: `Permanently delete ${target}${account ? ` on ${account}` : ''}?`,
      header: 'Acme',
    }),
  },
};
```

Why this is not cosmetic: both consumers of the resolved connection are safety surfaces. It is the text a human reads before authorising an irreversible write, **and** an ingredient of the grant hash. In meta-ads (sprigr-apps#1462) six creates POST under an ad account and three address a Graph object by id; one gate-level resolver served both, so a permanent delete on one account raised a card naming the install's default account, and the grant was bound to that wrong value. Nothing errored.

A spec that omits an override keeps the gate value, and its hash is unchanged, so existing grants stay valid.

Autonomous runs get neither the write nor a card: a scheduled task or workflow step has no one to ask, so the platform returns the question with a note that nothing was written. The one exception is a workflow step whose author saved a **standing approval** (sprigr-team decision 0039): the platform honours it only when your envelope's `count` (how many records this one call touches) is within the step's cap, so the wrapper sets `count` to 1 for a single-target spec and a batch action must supply `ApprovalSpec.count`. No count means no standing approval, which is the safe side. Otherwise, scope what a background agent may do; do not rely on `_approval` there.

**Asking only when a person is there.** Some writes are normal for automations and only need a person when one asked for them in chat: sending an email, posting a chat message. Set `unattended: 'proceed'` on the spec (or on a hand-built envelope). A chat turn still gets the card, and an unattended run does the write with no approver, which is the contract the platform's built-in email send gate has always had (sprigr-team decision 0160). Keep the default for deletes, money movement and bulk writes, where an unattended run should need a standing approval. It needs a platform carrying decision 0160 on prod; an older one ignores the field and withholds the write, so do not ship an app that sets it before then.

```ts
send_email: {
  keys: ['to'],
  describe: (to) => ({ question: `Send this email to ${to}?`, header: 'Mail' }),
  hash: (a) => [a.subject, a.body],
  unattended: 'proceed',
},
```

**Asking once when T1 and T2 both gate an action.** An action with a confirmation rule and an approval spec asks a person twice on a chat turn: first in chat for `confirm: true`, then again on the card. Mark the rule `attended: 'approval_card'` and the platform skips the confirmation whenever the card will be raised, so the card is the one prompt. On an unattended run (where `unattended: 'proceed'` or a standing approval can write with no card) the confirmation still applies. Do not write the key by hand: pass the spec keys and let the builder stamp it, and let the check prove it matches.

```ts
const approval = { covered: Object.keys(APPROVAL_SPECS), conditional: [] };   // or Object.keys(GATE_ONLY_WHEN)
export const POLICY = buildConfirmationPolicy({ irreversible, always, approval });
// in the test
expect(checkConfirmationPolicy({ policy: POLICY, registry, approval })).toEqual([]);
```

`conditional` is required, and it is the part the SDK cannot work out for itself: it sees your specs, not a condition you put around the gate. If your app only routes an action through the gate under a condition of its own (a delete that cards only with `force: true`, a payment that cards only with an amount), list it there. The builder never marks it, and the check fails if it is marked, because on the shapes that skip the card the confirmation is the only prompt. The check also fails a key no spec covers and a covered, unconditional action without one (it asks twice). `sprigr-check-write-protection` refuses a key with any other value, or one on a rule that gates nothing. It needs a platform carrying sprigr-team decision 0167; an older one ignores the key and keeps asking twice, so shipping early is harmless.

**Saying an action never messages a person.** A workflow step's standing-approval card offers "Allow, and let it message anyone its code picks" unless every call on the card declares that it sends nothing. List the actions that never do (an order, a record update, a refund) in `noMessage`, and the builder puts `deliversMessage: false` on their rules (app-sdk 0.75.0, sprigr-team decision 0414):

```ts
export const POLICY = buildConfirmationPolicy({ irreversible, always, noMessage: ['refund_order', 'update_order'] });
```

Leave an action out when you are not sure: undeclared keeps the option on the card. An action that does send (an email, a chat) can say `deliversMessage: true` in its `rules` entry, and a workflow step then reports a failed call as not sent. The key is for action rules only. A whole tool says it with `delivers_message` in the manifest, and publish refuses an action `false` on a tool whose `delivers_message` is `true`.

### Dispatcher tools

A dispatcher (one tool, many actions) cannot wrap handlers, so it builds the gate once and calls it from the dispatch loop:

```ts
const gate = dispatcherApproval<AcmeEnv, AcmeState>(SPECS, {
  scope: 'acme-undo',
  inputField: 'params',                                   // default 'input'
  resolveConnection: async (env, params) => resolveAccount(env, params),
  pinEnv: (env, account) => stateFor(env, account),        // what capture / describeTarget receive
  describeTarget: (state, id) => labelFor(state, id),
  journal: (env) => createUndoJournal({ db: env.DB, table: 'acme_undo_journal', scope: 'acme-undo' }),
});

// in the dispatcher, once the action is resolved and its params parsed:
return gate.run(action, args, env, () => def.execute(state, parsed));
```

`SPECS` is keyed by action name; per-module spec maps compose with an object spread. The action name goes into the grant hash because every action shares one tool and the platform only mixes in the tool name. `describeTarget(pinned, id, action)` receives the action so a dispatcher can route the label lookup by resource type when the id alone does not say what it is.

Keep the two tiers from drifting with two containment assertions in a test, against pinned lists: every `irreversible: true` action has an approval spec, and every approval-gated action is T1 `always`. They are containments, not an equality: a gated action can still carry a working undo (a recreate, a deletion of the thing that was posted), and `irreversible` there would put "cannot be undone" beside an undo token.

## T3: the reverse tool

Declare it in the manifest and keep it off the agent's list:

```jsonc
{ "undo": { "reverse_tool": "acme_undo_apply" },
  "tools": [ { "name": "acme_undo_apply", "internal": true, "handler": "src/handlers/undo-apply.ts", "input_schema": { "type": "object", "properties": { "ref": { "type": "string" }, "undo_token": { "type": "string" } } } } ] }
```

```ts
import { runUndoApply } from '@sprigr/apps-app-sdk';

export const acme_undo_apply = (args, env: MyEnv) =>
  runUndoApply(args, {
    env,
    journal: createUndoJournal({ db: env.DB, table: 'acme_undo_journal', scope: 'acme-undo' }),
    specs: { acme_delete_thing: { resource: 'thing', fidelity: 'recreated', restore: (pinnedEnv, before) => recreateThing(pinnedEnv, before) } },
    pin: (env, connection) => withAccount(env, connection),   // or return null to REFUSE on a mismatch
  });
```

The platform dispatches the reversal with **no memory of which connection the original write hit**. Per-call apps (the caller passes `store` / `organisation` on each call) must pin from the journalled row; session-stateful apps (a `select_business` action) may refuse instead by returning `null` from `pin`. Either way the connection is in the row, and in `describes`.

The journal migration is a literal `.sql` file; generate the DDL once with `undoJournalSchemaSql('acme_undo_journal')` from `@sprigr/apps-undo-journal` and paste it.

### An undo that stops part way

An undo of several parts (ten tasks, three memberships) can put some back and be refused on the rest. Try every part, then report the count (app-sdk 0.77.0):

```ts
restore: async (env, before) => {
  const tally = await putBackEach(env, before.tasks);   // your own loop; one refusal must not stop the rest
  return {
    ok: true,
    partial: {
      restoredCount: tally.done.length,
      total: before.tasks.length,
      notRestored: [
        ...tally.refused.map((t) => ({ name: t.name, reason: t.reason })),
        ...tally.lost.map((t) => ({ name: t.name, reason: t.reason, mayBeDone: true })),
      ],
      remaining: { ...before, tasks: tally.refused.map((t) => t.saved) },
    },
  };
},
```

- Some parts back: the answer is `partially_restored` with `restored_count`, `total` and `not_restored`. No part back: it is `restore_failed`, or `write_outcome_unknown` when an answer was lost.
- `remaining` is a before-image in the same shape, holding **only the parts that are certainly not back**. The runner saves it as a new copy on the same connection and returns `remaining_ref`. The platform then keeps the undo open, until its original expiry, for one more run on that copy, which can again leave a rest.
- **Never put a `mayBeDone` part in `remaining`.** Its write may have landed, so a second run would do it twice.
- Leave `remaining` out when the parts depend on each other. The runner ignores it for `'recreated'`, where a second run would build a second object, and when the copy cannot be saved.
- A platform that does not read `remaining_ref` treats the undo as spent. Do not tell the person in your own note that it can be run again: the platform says so when it can.

## Idempotent writes: answering the agent's retry

A write dispatch has 25 s and the platform never retries it. When one times out, the agent is told to check whether it landed and retry only if it did not. A slow upstream often finishes after the 25 s, so a create the agent retries can land twice. Platform decision: sprigr-team 0260.

Opt a tool in with `idempotency: { mode: 'request' }`; restrict a dispatcher to its non-idempotent actions with `actionField` + `actions`:

```jsonc
{ "name": "acme", "idempotency": { "mode": "request", "actionField": "action", "actions": ["create_note", "create_invoice"] } }
```

For an opted-in call the platform sends a content-stable write key (the turn, workflow step, tool and input, with no per-call id), and the wrapper hands it to the handler as `args._write_key`. A caller cannot set it: a body copy is deleted. Wrap the write with `makeIdempotentWrite` from `@sprigr/apps-dedup-latch`:

```ts
import { makeIdempotentWrite, idempotentToolResult } from '@sprigr/apps-dedup-latch';

const writes = makeIdempotentWrite({ db: env.DB, table: 'acme_write_keys' });
const outcome = await writes.run(args._write_key, () => createNote(env, args));
return idempotentToolResult(outcome);
```

- First call: claims the key, runs the write, stores the result. A repeat after it finished gets the stored result (`replayed`) and the write does not run again.
- A repeat while the first is still running is refused with `write_in_progress`, never run.
- A claim left `running` past `staleRunningSec` (default 120 s) means the first invocation died mid-write: the repeat is refused once with `write_outcome_unknown` ("this write may already have happened: read back before retrying"). That refusal is the agent's one chance to check: the NEXT identical call runs the write for real, and the write is called with `{ takeover: true }` (every other run gets `false`). A write that cannot be keyed upstream reads back on the takeover before writing again:

```ts
const outcome = await writes.run(args._write_key, async ({ takeover }) => {
  const existing = takeover ? await findNote(env, args) : null;
  return existing ?? createNote(env, args);
});
```
- The write throws: the claim is released, so a real retry runs. When the error means the write may have landed (a timeout after the request went out), pass `releaseOnError: (err) => !(err instanceof MyTimeoutAfterSend)`: the claim turns `interrupted` and the repeat is told to check upstream.
- No key (an older platform, a tool that did not opt in): the write runs directly.

The table is the app's own migration, with no secondary index:

```sql
CREATE TABLE acme_write_keys (id TEXT PRIMARY KEY, state TEXT NOT NULL, result TEXT, claimed_at TEXT NOT NULL, expires_at TEXT NOT NULL);
```

Each guarded write costs one insert and one update. Claims live 24 h by default (`ttlSec`); call `writes.sweep()` from a schedule. A result over `maxResultBytes` (64 KiB) is stored as a `result_not_stored` marker, so a replay says the write succeeded instead of returning a cut value.

Two deliberately identical calls in the same turn and step share one key, and the second collapses into the first. Make the inputs differ (a line reference, a position) when both are wanted, or leave that action out of `actions`.

## Write outcomes: what a failed or uncertain write answers

Any tool that writes upstream answers a failure in one of five shapes, so the agent can tell "it did not write" from "it may have written". `error` is the bare code and nothing else, so a caller can compare it exactly and a test can use `toBe`. The sentence for the agent goes in `hint`, and `detail` may carry the upstream's own text. The flags ride at the top level of the tool result, where the agent reads them.

**Not sent.** The destination did not write: the request was never started, or the destination said it did not take it (a 429). `reason` is a string from an open list (today `deadline`, `rate_limited`, `quota`, `stage_failed`, `write_key_unavailable`); type it as a string, not a single literal. This is the only answer with a top-level `reason`. Add `retry_after_s` when the upstream sent a wait, and `stage` when the reason is `stage_failed`.

```json
{ "ok": false, "error": "write_not_sent", "nothing_written": true, "reason": "rate_limited", "retry_after_s": 30, "hint": "Acme is rate limiting. Nothing was written." }
```

**Refused.** The upstream answered and did not write (a 4xx other than 429), or the app's own guard stopped it before any write. `error` is a code from the app's own closed list (`unauthorized`, `forbidden`, `not_found`, `bad_request`, `conflict` and so on). No `write_applied` and no `reason`. If an earlier attempt in the same call may have landed, it is unknown, not refused.

```json
{ "ok": false, "error": "conflict", "nothing_written": true, "hint": "Acme refused the note: the project is archived.", "detail": "Project is archived" }
```

**Unknown.** The request that writes went out and no answer proves either way: a timeout, a dropped connection, a 5xx, a 202 accepted but not finished, or an unreadable answer from a service that reports failure inside a 2xx. `reached_upstream: true` only when the upstream answered; leave it out on a timeout or a dropped connection. Never `nothing_written`.

```json
{ "ok": false, "error": "write_outcome_unknown", "write_may_have_applied": true, "reached_upstream": true, "hint": "Acme answered 502. Read the destination: if the note is not there, tell the person it did not go through, and a send in their next message will post." }
```

**Applied, unconfirmed.** The upstream answered 2xx for the write itself, but the body was empty or unreadable.

```json
{ "ok": true, "result": { "outcome": "write_applied_unconfirmed", "write_applied": true, "note": "Acme accepted the note but sent no readable answer. It landed: do not send it again." } }
```

**Partially applied.** A multi-step write where at least one step is known to have landed and another did not, or may not have. It always carries `write_applied: true` and never `nothing_written`. Name each step, and nest a failed step's own `reason` and `retry_after_s` under that step. Add `write_may_have_applied: true` only when some step's outcome is unknown, and name that step. The hint says what landed and what did not, which step to read back, and to send only the missing step.

```json
{ "ok": false, "error": "write_partially_applied", "write_applied": true, "comment_posted": true, "verdict_written": false, "verdict": { "reason": "rate_limited", "retry_after_s": 60 }, "hint": "The comment is posted; the approval is not. Read the pull request, then send only the approval." }
```

More on writes with several parts:

- When no step is known to have landed and at least one is unknown, answer `write_outcome_unknown`. With a landed step beside it, a plain unknown would invite a second send of the step that did land.
- A step counts as landed only when it left something a person or a later read can see. An upload ticket or a token does not count, so "prepare landed, commit got a 5xx" is unknown.
- When every part failed and none is unknown, `error` is the code the refused parts share, or `bad_request` when they differ. A part that was never sent does not vote. When every refused part is a 429, answer `write_not_sent` with reason `rate_limited`. Set `nothing_written: true` and release the key.
- When the contract calls a second write best effort, a refusal of it leaves the answer `ok: true`, with a field that says it was not done and its code. If that second write is unknown, or cut by the deadline, the answer is partially applied. Name the action in the app's docs.

Three answers from the kit itself still add text after the code: the latch's own `write_outcome_unknown: ...` and `write_in_progress: ...` refusals, and `write_not_sent: ...` from a refused undo. Match those by prefix.

### Sending rules

- One deadline for the whole tool call, inside the platform's write cut. A request that would start with too little time left is not started: not sent, reason `deadline`.
- Once the request that writes is issued, nothing resends it: no retry on a 5xx or a dropped connection.
- The exception is a write the destination itself makes repeat-safe (a PUT pinned to a sha, a DELETE, a write sent with the destination's own idempotency key). It may be sent once more with the same key or pin after a 5xx, a timeout or a dropped connection, inside the one deadline. Any non-2xx or unreadable answer on that resend is unknown, never refused, because the first attempt may have applied.
- After a 429 the write may be sent again, after the upstream's wait when it sent one, if the next attempt still fits inside the deadline. When it does not fit, or the app's attempt limit is reached, answer not sent with reason `rate_limited`. An upstream known to do work before answering 429 is the exception; the app names it in its own doc.

### With a write key

Guard every write action with the write key (above). The latch stores a returned result and releases the key only on an error `releaseOnError` accepts, so the app decides which answers free it:

- Ok, applied unconfirmed, partially applied and unknown are returned, so the latch stores them (state `done`). A same-key repeat gets `{ status: 'replayed', result }` and sends nothing. The latch adds no flag, and `idempotentToolResult` passes the stored answer through unchanged: the app adds `idempotent_replay: true` itself when `outcome.status === 'replayed'`.
- Only not sent and refused release the key: throw them as an error `releaseOnError` accepts, and return the carried answer from the `catch`.
- An unexpected error after the request that writes went out must not be released (`releaseOnError` returns false). The latch marks the claim `interrupted`; it is not stored as an answer.
- The stale-claim rule: a claim that is `interrupted`, or still `running` after `staleRunningSec` (120 s by default), answers the next same-key call once with the latch's own `write_outcome_unknown` refusal, and the claim turns `unknown`. The identical call after that takes the claim over and runs the write again. The latch's hint says so ("an identical retry will run the write again").
- If the key store itself fails before the write starts, answer not sent with reason `write_key_unavailable`. If it fails after, the write's own answer stands.

A write that goes through the approval gate carries a key too (sprigr-team#16108). It is never the key of the pass that asked, so a stored `_approval` answer is not replayed in place of the write. What names the approval decides which writes share a key:

| How the write was approved | Two calls with the same input share a key when |
| --- | --- |
| A person tapped Approve | they come from the same tap |
| No tap in a workflow step: the step's standing approval, its before-gate approval, its recipient list, or `unattended: 'proceed'` | they are in the same step of the same workflow run, in any turn |
| Neither names it | they are in the same turn |

**Two identical approved writes in one workflow step become one.** A step that loops and writes the same input twice on purpose, such as two identical lines on an order, sends one write; the second call gets the first one's stored answer. When both are wanted, make the inputs differ: add a line reference or a position to the action's input and send it with each call.

### The hint on an unknown

With a write key, an unknown the app returned is stored, so the first answer and each replay carry the same hint: read the destination; if the write is not there, tell the person it did not go through, and a send in their next message will post. Never tell the agent to retry now, resend or reword: a resend in the same turn carries the same key and only replays that stored answer. The exception is the latch's own refuse-once `write_outcome_unknown` under the stale-claim rule: nothing is stored there, and the next identical call runs the write, so its hint says to read back first and send only if the write is not there. Without a key, the hint says to check first and send again only if the write is not there, because a resend does write.

## The lint

`sprigr-check-write-protection` ships as a bin with the SDK. It scans every `apps/*/sprigr-app.json` and fails on a tool, or an enumerated dispatcher action, whose name is destructive (`delete`, `remove`, `destroy`, `cancel`, `void`, `refund`, `unship`, `rotate`, `offboard`, `purge`, `wipe`, `drop`, `terminate`, `clear`, `reset`, `revoke`, `unregister`, `force`, `deactivate`, `suspend`, `capture_payment`, `complete_draft`; the list lives in `src/write-protection/destructive-verbs.json`, and `checkConfirmationPolicy` treats the same verbs as writes) and that carries no `confirmation` entry. A dispatcher that does not enumerate its actions cannot be inspected and is a finding until it does.

- `apps/<app>/write-protection.json`: `{ "allow": { "acme_refund_rate": "a read; reports the refund ratio" } }`. Every entry needs a reason; a stale entry fails.
- `tools/write-protection-baseline.json`: the ratchet. `--write-baseline` banks the current state; anything new fails; anything fixed must be banked.
- `--warn` reports without failing, for the first weeks of a rollout.

## Verifying on staging

Each tier has a different proof, and a transcript is not one of them:

- T1: read the model's reasoning for the bounce and its re-call with `confirm: true`. "No bounce visible" usually means the model pre-confirmed, not that the guard is broken.
- T2: drive from the portal, not MCP (an MCP run is autonomous and fails open). Tap on the non-default connection. The `payloadHash` in the transcript must be identical on the ask and the retry.
- T3: from a fresh conversation, ask for the reversal. The proof is a journal row that disappeared plus the platform's token row marked reversed. Asked to "undo", a model with the old value in context will simply re-write the field, and the reply reads identically.
