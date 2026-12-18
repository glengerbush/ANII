# Offline planning in ANII

Implementation and release checks · 2026-12-17 · Web/PWA and native Android

## Getting started

Use the production build over HTTPS or localhost. Open the installed PWA online and wait for **Synced**. On [Android](android.md), connect to an updated server and wait for the same indicator. The Vite development server does not install the service worker. Devices keep a copy of the shared plan. Only use offline sync on trusted devices.

Tap the sync indicator for the last successful sync, pending edits, retry, export and conflict review. When the server database changes, both clients verify that the plan and pending edits still match the reset confirmation. If anything changed, review the current edits before resetting. Save or export unsynced work before clearing site data or uninstalling. If the server is restored or replaced, export pending work before resetting the device copy. Exports are readable JSON for recovery and can contain private task text.

If a download arrives before an upload receipt, the item appears once and stays pending until the server confirms it. If an old offline Project link matches more than one Project after sync, reopen the Project from the list before saving.

Browser drafts follow a Task through its first sync. Each edit has its own recovery key. A save in another tab can only clear the revision it saved. If several unsaved drafts remain, reopen the Task after saving the first to review the next. If the plan changes, refresh before editing. **Sync status → Export older drafts** appears when this browser holds drafts from another plan or an older version that saved only a numeric ID. The browser keeps those drafts separate so they cannot overwrite an unrelated Task. The export is a local JSON file for manual recovery.

When two people edit different Task fields, both edits survive. If they change the same field differently, review the conflict. An intervening completion and reopening requires review even when an earlier offline edit has already synced. Queue up keeps the day you acted on, so reconnecting tomorrow preserves tomorrow’s dismissals.

When you switch Profiles in another tab, Quick add, Backlog and Project drafts stay in their original tab. If the Profile changed while you typed, review the displayed Profile and submit again. Open Task editors refresh untouched fields when switching Profiles. Unsaved Task edits stay locked to the original Profile until you switch back.

Check plan, direct forms and sync all check ownership when applying Queue up. If another Profile queued a Task first, review keeps that person’s queue intact. You can discard your change or wait until the Task is available. Retrying after the owner dismisses it shares it with Everyone and respects that day’s dismissal.

If another person changes the Task while your Completion is pending, the open Task stays visible for review. This also applies when you queued, labeled or edited the Task first.

Project history keeps the day you marked a Project complete, even if it syncs later. Existing entries keep their original timestamps. Additions to the same Project sync in order, so a blocked link can delay the next addition.

A disputed Project deletion or completion leaves the server version visible. Review the latest Project before confirming again. Reopen a completed Project to add or link Tasks. You can still edit and remove existing Tasks.

If an open Project is deleted elsewhere, ANII returns to Projects. A conflicting rename compares the original name you saw with the latest server name, even after a refresh. Project links wait for pending Project creation across multiple uploads.

If a Project is deleted or completed before a new Task syncs, open **Sync status**. Choose **Save without project** or **Save in project** and select an active Project. The same Task keeps its pending edits and queue actions. A destination must be active both when the creation replays and in the current plan. Sync a newly reopened Project before choosing it.

If sync flags a change over 1 MB, the device keeps it for review. The limit includes both the original and edited values. Shorten the notes in **Edit result** and choose **Keep mine**, or export your pending changes before choosing **Use server**. Independent changes continue syncing.

A Chore draft stays attached to the same Chore through first sync. If two people rename it, use **Edit result** to choose a title and **Keep mine** to save the correction.

A Schedule editor keeps the original date and assignee while open. If either changes before you save, reopen the editor to check the new Schedule. If it changes after your local save, use **Sync status** to review the conflict. When a recipient has since hidden the Task for the day, **Use server** keeps the dismissal and **Keep mine** restores visibility for the assignment day.

A failed prerequisite replacement leaves the original prerequisite in place. **Keep mine** becomes available when the replacement is valid. A deleted destination for an ordered move or a newer Chore turn can make a retry impossible. Use the server version and make a fresh change if needed.

When two devices independently create the same Project name, choose the existing active Project to move your pending additions there, or edit the name to keep both. Reuse is unavailable for pending removals, reordering, renames, completion or deletion. Discarding the local Project keeps the Tasks without that label. If you already renamed the draft, confirm its final name once. The linked Tasks then sync under that name.

If another device deletes a Task you edited offline, **Save as new** shows the latest draft from all pending edits. If several Profiles contributed or the original Profile was removed, choose the creator of the new Task. For a single current author you can edit the proposed result before saving. One decision creates one Task. Compatible pending actions, such as Queue up or adding a Project, follow the new Task. Check sync status for actions that need a separate decision, including deletion, completion and moves. Previously synced relationships and assignments stay with the deleted Task.

The clients share a [planner](../src/lib/offline/engine.ts) and [sync v1](sync-v1.md). The browser stores a transactional IndexedDB snapshot and outbox, and Android stores the same data per URL in SQLite. Each view is rebuilt from these two inputs. Web Locks coordinate tabs when available. Android uses WorkManager for background retries. Both retry while open.

## Verification

Use a disposable server with `DATABASE_PATH=:memory: npm run build` followed by `DATABASE_PATH=:memory: ORIGIN=http://127.0.0.1:5197 PORT=5197 node build`. Run `npm test` for domain and protocol coverage. With Playwright and its browsers available, run `node tests/browser/offline.cjs` and `BROWSER=webkit node tests/browser/offline.cjs`. Run the [Android tests](android.md) against the same server. These tests write sample data. Keep physical device, storage pressure and update qualification separate from automated coverage.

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
- **Durability** — Store a confirmed base, an ordered outbox and a projected view. Apply downloaded changes to the base, then replay unresolved local intentions to form the view. Never replace dirty rows with a fresh snapshot. Multiple browser tabs share one transactional outbox with Web Locks where supported and change notifications. Server deduplication remains mandatory even with a lease.

### Sync contract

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
