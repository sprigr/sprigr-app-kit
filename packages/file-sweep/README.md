# @sprigr/apps-file-sweep

A bounded, resumable sweep of a marketplace app's own `env.SPRIGR.files` store, deleting entries past their life.

The platform never prunes an app's store while the install lives. An app that keeps copies nothing reads after their link expires (offloaded read results, attachment copies, staged uploads) needs its own sweep. This package is the walk those sweeps share. The app supplies:

- **which keys are its to judge** (`classify`, null = leave it alone),
- **when one has expired** (`isExpired`),
- **where the walk's state lives** between ticks (`state.read` / `state.write`, e.g. a settings row in the install's D1).

```bash
npm install @sprigr/apps-file-sweep   # exact-pin it, like every @sprigr/apps-* package
```

```ts
import { runFileSweep, totalOf } from '@sprigr/apps-file-sweep';

const OFFLOAD_KEY = /^read_file\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/[0-9a-f]{40}\/[^/]+$/;

const until = Date.now() + 20_000;                   // this tick's budget
const result = await runFileSweep({
  files: env.SPRIGR.files,
  prefixes: ['read_file/'],
  classify: (key) => (OFFLOAD_KEY.test(key) ? 'read_file' : null),
  isExpired: (uploadedMs, asOf) => uploadedMs + 7 * 86_400_000 < asOf,   // asOf: this tick's time
  maxWalkAgeMs: 2 * 86_400_000,                      // optional: close an unfinished walk after 2 days
  mode: 'delete',
  walkId: new Date().toISOString().slice(0, 10),      // one walk per UTC day
  state: { read: () => getSetting(db, KEY), write: (raw) => setSetting(db, KEY, raw) },
  hasBudget: () => Date.now() < until,
});
if (result.finished_now && result.state) {
  const deleted = totalOf(result.state.deleted);
  // log one summary per walk
}
```

## What it never does

- **Delete a key `classify` did not name.** Directory markers and keys in a shape the app never writes are counted in `skipped` and left alone. Write `classify` to match only the exact key shape your app writes.
- **Expire an entry with no parseable `uploaded` time.**
- **Delete anything in `report` mode.** Report mode counts `seen`, `expired` and `skipped` per kind and keeps up to `sampleSize` expired keys in `samples`, so a first run can be reviewed before deletes start.
- **Throw.** A failed listing or delete ends the tick; the walk resumes from the same page next tick. A listing whose answer has no `files` array (`{ok:false}`, null) is a failed listing, never an empty last page.

## The walk

One `files.list(prefix, { cursor })` page at a time, following the platform's cursor. A page's counts are merged only once the whole page is judged, so a page cut short by the delete cap or the budget is listed again next tick and never counted twice. An unfinished walk resumes until done, unless `maxWalkAgeMs` is set: then, once it is older than that and the caller passes a new `walkId`, it is closed, its totals come back once as `rolled_over`, and a fresh walk starts. A finished walk starts again only under a new `walkId`. A mode change starts a fresh walk.

Expiry is judged against `asOf`, the tick's own time, so a walk that runs for days keeps removing what ages out while it runs. Every result carries `stop_reason` (`finished`, `already_done`, `listing_cap`, `delete_cap`, `budget`, `listing_failed`, `delete_failed`, `state_unreadable`, `no_files_api`), and the state keeps the last one as `last_stop`.

Per tick: at most `maxListingsPerTick` listings (default 16) and `maxDeletesPerTick` deletes (default 200), each started only while `hasBudget()` is true and each bounded by `callTimeoutMs` (default 10s).

`deleteOptions(entry)` adds fields to each `files.delete` call (an `owner_ref` for an actor-scoped store), and `accept(entry)` filters entries after `classify`.

## Upgrading from 0.1.0 to 0.2.0

- **`isExpired(uploadedMs, asOf, kind)`**: the second argument is now this tick's own time, not the walk's start. A rule written as `uploadedMs + LIFE < startedAt` keeps compiling and now means "older than LIFE now". Under 0.1.0 a walk that ran for days could only delete what had expired on its first day (sprigr-apps#6896). Check that your rule is still what you mean when it is judged at each tick.
- **`stop_reason`** on every result and **`last_stop`** in the state say why a tick ended. Log it beside your counts: a sweep that keeps stopping on `budget` or `delete_cap` is falling behind.
- **`maxWalkAgeMs`** (new, optional, no default): set it to bound how long one walk may run. When an unfinished walk is closed, the result's `rolled_over` carries its id, mode, start, `listings` and tallies, once. A rolled-over walk with `listings: 0` judged nothing.
- **A listing with no `files` array**, or one that throws, now ends the tick as `listing_failed` and the prefix is listed again next tick. Under 0.1.0, `{ok:false}` read as an empty last page and could end a walk early as finished.
- **A saved 0.1.0 state is read as is.** It has no `last_stop`, and a walk in progress carries on under the new horizon.
