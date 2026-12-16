# Offline planning in ANII

Proposed specification · 2026-12-16 · Web/PWA and native Android

## What a person can rely on

After one complete online sync, open ANII in airplane mode, including after closing the app. Browse, search and edit the local plan immediately. A locally saved change survives a normal restart. Reconnecting automatically sends pending work, brings down other people's changes and identifies decisions that need attention. No silent overwrite, duplicate creation, or extra chore rotation.

The first connection still needs the server URL and a successful bootstrap. Show setup or retry when no complete copy exists. Never present a missing database as an empty plan. Show the last successful sync time so a stale plan is recognizable.

| Available offline | Requires the server |
| --- | --- |
| Now, Backlog, Projects, Calendar, Chores, completed history and local search/filters | First setup, adding/removing profiles, changing server settings, backup/restore |
| Create, edit, label, schedule, assign, queue, dismiss, focus, reorder, complete, reopen and delete tasks. Edit dependencies. Create, rename, complete, reopen, reorder tasks in and delete projects | AI capture processing, accepting AI proposals and AI plan checks. Keep unsent text as a local draft and let the user send it when online |
| Manage chore schedules and rotation, view accrual, reassign, complete and undo. Switch between previously synced profiles | Any data outside the last complete replica. Say when a result depends on a connection |

Shared work is as fresh as the last sync. Use the same domain rules as online, including the server's resolved IANA time zone, three Focus slots, daily dismissals and shared project order. Days advance locally even when disconnected. See [task rules](../CONTEXT.md), [task operations](task-architecture.md) and [chores](chores.md).

## Save and recovery experience

1. Read from the local database first. Persist the command, original values and updated local view together before clearing any input or showing success. A process kill must leave all three or none. On a failed local write keep the typed text and show a storage error with retry and copy/export actions.
2. Show a compact state in the app header. Examples include **Offline · 3 pending**, **Syncing**, **Synced** and **2 conflicts**. Distinguish **Saved on this device** from server confirmation. A failed refresh after acknowledgement must never ask for another create.
3. Tapping the state opens a list of pending, rejected and conflicted work with affected titles, acting profiles, last sync, retry and export. Pending markers follow affected items across screens. Allow normal work while syncing. A blocked item pauses its dependent operations only.
4. Retry automatically on launch, foreground, connectivity change and successful server contact, with capped exponential backoff and jitter. Allow manual sync. An online signal is a hint. Only a successful API exchange establishes reachability. Correctness cannot depend on background execution.
5. Never discard pending work on logout-like actions, profile changes, updates, rebootstrap or server replacement. Provide an explicit export of unsynced operations and human-readable drafts before reset, and confirm destructive discard. Never replay a draft against a different server or acting profile.

## Local data and transport

- **PWA** — Cache a versioned, offline-capable SvelteKit shell and its complete asset graph with a service worker. Support cold navigation to every supported route and deep link. Hydrate from IndexedDB, including local indexes and the outbox. Do not cache profile-specific HTML, POST responses, or API failures as the app shell. Keep the previous shell usable until the new bundle and database migration succeed. Request persistent storage where available. Browser eviction, clearing site data and uninstall can destroy unsynced data. Report loss of the local store when detectable and offer safe bootstrap. Verify installation on HTTPS.
- **Android** — Use Room/SQLite for the same state and operations, exposed as observable screen data. Replace network-only reads in `AppModel` and intercept writes at the task/other command boundaries. Use WorkManager with a network constraint plus foreground sync. Exclude replicas, pending commands and device identity from automatic backup/restore. Never transmit an old outbox to an edited server URL.
- **Partitioning** — Namespace storage by canonical server identity and database generation. Store shared records once and scope placements, hides, history and drafts to their original profiles as appropriate. ANII profiles are planning perspectives, not authentication. A device with a local replica can read shared data while disconnected. Explain this on initial enablement. Do not replicate secrets or unrelated server configuration.
- **Server** — Keep SQLite authoritative. Introduce stable public IDs for offline-created entities alongside existing numeric keys. Backfill once, including profiles and relationship references. Use a server-issued monotonically increasing sequence for changes and opaque record revisions. Device timestamps never decide a winner. Record all mutation paths, including existing web/mobile actions, AI acceptance, profile deletion and generated chore occurrences, in the same transaction as their change feed entries. Retain existing domain validators and the restore gate.
- **Durability** — Store a confirmed base, an ordered outbox and a projected view. Apply downloaded changes to the base, then replay unresolved local intentions to form the view. Never replace dirty rows with a fresh snapshot. Multiple browser tabs share one transactional outbox with short renewable worker leases and change notifications. Server deduplication remains mandatory even with a lease.

### Proposed sync contract

| Exchange | Required behavior |
| --- | --- |
| Bootstrap | Return protocol version, server ID, database generation, resolved zone, server day, profiles, records, relationships and a consistent high-water cursor. Stage pages from one snapshot. Atomically promote only after validation. Resume or restart incomplete downloads. |
| Pull after cursor | Return ordered, paginated committed changes and tombstones through a fixed watermark. Keep atomic groups together. Commit a page and its cursor locally together. Repeated pages are harmless. Expired cursor requests a fresh snapshot with outbox preserved. |
| Push commands | Each command includes a stable random operation ID, original actor, device ID and sequence, generation, kind, target, base revision and changed-field base values, patch or intent, relevant calendar day, and prerequisite operation IDs. Reference client-created projects/tasks by public ID. Reject unknown protocol versions before applying changes. |
| Acknowledge | Return per-command applied, already applied, conflict, validation failure or dependent-blocked status, canonical values/IDs and revisions. Save operation ID, payload digest and result atomically with the mutation. Reusing an ID with a different payload is an error. Persist acknowledgements before removing local work. Never advance the pull cursor past other clients' unseen changes. |

Send causally related commands in order. A project, its new task and the link can use one atomic group. Serialize conflicting writes using server transactions. Lost acknowledgement retries reuse the same operation ID, including after restart. Keep deduplication evidence for the supported offline horizon. If evidence has expired, require reconciliation before replay of ambiguous commands. A restore or replacement must rotate the generation even if it restores old IDs and counters. Quarantine old pending work for export or explicit review against the new base.

## Conflict decisions

Compare the original base, this device's proposed value and the latest committed value. If only one side changed, keep that change. If both reached the same value, acknowledge without a second side effect. If both changed differently, preserve both. Merge independent fields only when the combined result passes current domain checks.

| Concurrent work | Result |
| --- | --- |
| One person edits notes, another edits duration | Keep both automatically. Different edits to the same notes require review with the original text and both versions available. |
| Assignment or start date changes | Treat the pair as a single schedule. Never silently switch the assignee, turn work into Everyone, or move someone else's queued task. Show both schedules. A removed profile requires choosing a replacement explicitly. |
| Queue, Focus, dismissals and order | Merge independent profiles separately. Keep dismissals scoped to the intended day, never apply yesterday's hide today. Preserve an offline quick-add's intended start day. Rebase moves using neighboring stable IDs. Missing anchors, concurrent moves of the same item, or a full Focus section require placement review. Never evict an existing priority silently. |
| Project labels, dependencies and ordering | Merge independent set changes. Revalidate references, linked project state and cycles on the server. Surface conflicting membership, missing targets or invalid moves. Project order is shared. A name collision offers rename or explicit reuse, with dependent links remapped only after confirmation. |
| Completion, reopen or deletion | Identical completion is one transition with one history consequence. Preserve compatible content edits on completed work. Opposing transitions since the base require review, including complete-then-reopen. Keep tombstones. For edit versus delete, offer discard or save as a new item. Never resurrect the original silently. |
| Chores | Identify occurrences by stable schedule and covered due dates. Two devices checking the same occurrence clear it and rotate once. A check clears only the dates the person saw. New accrual must remain outstanding. Reconcile schedule edits, changed rotation, reassignment, or invalid undo with an explicit preview before altering a later turn. |

The conflict list survives restart. Each entry shows the object, actor when known, changed fields, **Original**, **On this device**, and **On server**. Offer **Keep mine**, **Use server**, or **Edit result** when valid, and **Save as new** for deleted records. Explain downstream effects such as dependent tasks or a changed chore assignee. Allow deferral. Submit a resolution as a new operation conditional on the displayed server revision. If another edit wins the race, show the updated comparison and retain the user's choice as a draft. A successful resolution unblocks dependent work and removes the conflict on all relevant screens.

## Delivery and release checks

1. Implement the sync protocol and capture existing online writes. Verify migration on a copy of a populated database and verify old clients still work. Publish common fixtures for client and server projections.
2. Implement the conflict rules and recovery flow alongside the two local clients. Enable offline writes only for supported protocol versions. Older servers retain online behavior and a clear explanation.
3. Qualify installed iPhone and desktop PWAs and native Android with one shared test server. For each client, sync, go offline, close completely, relaunch through a deep link, create a project and linked task, update the queue, check a chore, reconnect and verify a second client sees each change exactly once.
4. Run two disconnected clients against every conflict row above. Reconnect in both orders, restart during resolution, and verify all clients converge to the same accepted state with no lost drafts. Include duplicate requests, a lost response after commit, a partial pull, two tabs, offline midnight/DST, clock skew, storage full, a deleted profile, a restored database, an expired cursor and an app upgrade with pending edits.
5. Record results, pending/conflict counts and recovery steps without logging task contents. No release while any acknowledged local edit can vanish under normal restart, a retry duplicates a side effect, or an unresolved conflict blocks unrelated work.
