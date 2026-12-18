# Task modules

The PWA and Android share a local planner. Direct requests and offline replay both use the server’s transactional Task operations.

## Shared Task operations

[Task intent](../src/lib/domain/task-intent.ts) defines the actions allowed in each view, which field identifies the Task, and how to interpret state, assignment, queue and move inputs. Direct saves and the local planner check these rules before writing. Both web paths reject repeated Task fields before flattening the form.

[Direct Task operations](../src/lib/server/task-operations.ts) enforce Profile and date checks and coordinate SQLite writes. The local planner resolves temporary IDs and records Pending changes. The server still validates each command during replay.

`task-actions.ts` is the web adapter. It reads forms and returns Svelte action results; `redirectAfterSave` still controls progressive web navigation. The mobile route decodes JSON and invokes the same Task operation directly. Task mutations no longer construct a simulated web Request or translate a web redirect. Non-task flows (including Chat, Settings, and project lifecycle actions) retain their existing handling. Mobile reads still reuse page loaders.

[Save receipt](../src/lib/save-receipt.ts) distinguishes rejection, an unconfirmed response and a saved change whose refresh failed. Once the server or local planner confirms the write, the UI can offer a refresh without repeating the action.

## Project actions and Pending change review

[Project intent](../src/lib/domain/project-intent.ts) reads the submitted selection on the Projects list and the route ID on a Project detail page. Direct writes and the local planner both verify the name and Completion observed when the user opened a deletion dialog.

[Pending change review](../src/lib/offline/pending-review.ts) builds the same decision for display and approval. The PWA and Android return its version when resolving a conflict. Save as new includes names from related actions so a changed destination requires another look. Unrelated changes leave the decision valid.

Each Save as new decision counts once in both clients, even when it covers multiple edits and a Project link. Export and retry still use the original Pending changes. During one sync, [the local planner](../src/lib/offline/plan.ts) can reuse a read for adjacent rejected Schedules on the same review day. A different day, an intervening command or the next sync starts a fresh read.

## Now warnings

[Now warnings](../src/lib/domain/now-warnings.ts) uses the displayed Tasks and daily capacity. Dismissals follow the plan, Profile, day and warning facts. Reordering or replacing temporary numeric IDs preserves dismissal. A different Task with the same title can still trigger a warning.

## Queue order

[Task drag](../src/lib/task-drag.svelte.ts) coordinates pointer and keyboard pickups in Now, Backlog and Project lists. A changed list cancels a pickup. After waiting for Task edits, the move rechecks the plan, Profile, day and route. An unchanged or out-of-bounds drop sends no request.

Backlog and Project moves without an observed version assume zero, so they fail once the Task has already moved. Now also accepts older position-only moves. Current clients send the move version and use the crossed neighbor as the destination when available.

When a device reconnects after midnight, both the replica and SQLite place Tasks already due on the current plan day before replaying a delayed Queue up. The original action day still determines the Schedule date, personal dismissals and Completion history.

[Placement rules](../src/lib/domain/placements.ts) decide visibility, Backlog and Now order, and Focus capacity. The inputs are a Profile, a day and one row per Task. New arrivals sort by start date and Task ID. Existing manual order survives. A returning Task can reclaim a Focus slot only if one is free.

[Planning](../src/lib/server/planning.ts) joins those inputs in SQLite and persists changed placements in the domain transaction. Its preview can check an older day without changing today’s order. The [local Plan](../src/lib/offline/plan.ts) supplies the same inputs from confirmed records and pending commands, including placements for other Profiles affected by an assignment.

## Task edits

Each open editor registers its [Task save group](../src/lib/task-autosave.ts) with navigation. Closing waits for content, Project links and prerequisite rows. A rejection during that attempt leaves the editor open with the error visible. The user can correct it or close again. The Schedule keeps its separate draft and guard.

The [Schedule draft](../src/lib/schedule-draft.ts) keeps the observed Schedule and the editing Profile together. A successful save retires only the submitted revision, even when the user has reopened the editor and entered the same date again. Restarting title autosave cannot reset a dirty Schedule. An unsaved date survives reload in the same browser tab when session storage is available. After a Profile switch, return to the original Profile to save it or explicitly discard the change.

[Task edit rules](../src/lib/domain/task-edit.ts) validate drafts and convert hours to minutes. The web editor, Android’s bundled planner, and direct requests use the same limits. Invalid drafts remain editable and produce no pending command. The server validates the submitted patch independently. Only touched fields and their original values participate in a conflict check.

If a browser refuses a draft update, the editor keeps the new date in memory and tracks the last revision written to storage. Discard still targets that revision. After a confirmed save, retrying cleanup only removes the matching draft. A hard reload loses the in-memory receipt, so the old draft can reappear if removal keeps failing.

## Conflict checks

Complete, Reopen and Delete carry the Task state version visible when the user acted. The local planner and direct server write check it before acting, even if a sync finished while the editor was saving. The version counts state transitions, so a second Completion invalidates an old Reopen while a title edit leaves it valid. Replay checks the queued observation again.

Profile replacement reviews include the missing Profile, its role and the permitted choices in the review version. If another Profile disappears, both clients reset the picker and the planner rejects stale selections.

Both clients pass the sent batch and its receipts separately to the sync engine. If a receipt is missing, the engine keeps the changes pending for retry with the same operation IDs. A change of server identity takes precedence and puts pending changes in quarantine.

[Pending change links](../src/lib/offline/pending-links.ts) track which writes must finish first and which operation proves an earlier change. Recovery can recompute dependencies after folding edits into a new Task. Only explicit operation replacements can redirect proof. A discarded operation cannot authorize an undo.

[Observation](../src/lib/domain/observation.ts) selects the values a change depends on. The local Plan captures those values at edit time. [ConflictReads](../src/lib/server/sync/conflict-reads.ts) reads them inside each replay savepoint. Lookups expire after that command, so a later command sees all preceding successful writes. A Project completion needs its Project. A deletion also checks membership. Personal moves need that Profile’s ordered placements.

With 50 Project completions and 300 unrelated Tasks in a disposable SQLite database, the former replay rebuilt the plan 50 times, loading 32,550 metadata rows and 15,000 unrelated Task rows. The same push now applies all 50 changes without a full metadata scan or a Task query. [Sync tests](../tests/integration/sync.test.ts) exercise both zero and 300 unrelated Tasks. [Offline tests](../tests/integration/offline.test.ts) cover a completion followed by a reopen and concurrent relationship changes.

## Native Task module

`android/app/src/main/java/org/anii/app/Tasks.kt` owns Task/Schedule decoding and Task mutation encoding. Screens work with `Task`, `Assignment`, `TaskDetails`, `TaskLocation`, and `TaskChange`. The module knows the wire fields, assignment sentinels, action destinations, and differences between Focus changes and moves relative to another Task.

`AppModel.changeTask` sends edits through the local planner once a replica exists. The HTTP adapter handles direct requests before bootstrap. The editor closes after successful save. A recording adapter tests the same TaskChange interface used by screens. Task JSON decoding is checked on Android; server transport tests and the existing device flows remain in place. Chores, project lifecycle, and other unrelated native flows are outside this module.

## Task reads

Four loaders repeated metadata assembly, issuing three reads for every task. `src/lib/server/task-reads.ts` batches prerequisites, dependents, and history, preserving the latest 20 history events **per task**.

A disposable in-memory fixture used 300 tasks (180 open, 120 completed), 20 queued tasks, 80 project tasks, 75 dependency edges, and 7,500 task events. Counts below are executed prepared statements after warming placement reconciliation; transaction-control statements are excluded.

| View | Metadata reads before | Metadata reads after | Total reads/statements before → after |
| --- | ---: | ---: | ---: |
| Now | 420 | 3 | 442 → 25 |
| Backlog | 900 | 3 | 918 → 21 |
| Project | 240 | 3 | 253 → 16 |
| Completed | 360 | 3 | 367 → 10 |

The batching prototype matched the previous metadata exactly for all four selections. The committed tests cover both dependency directions, unselected tasks, duplicate input, per-task history limits, and query counts that stay bounded as selections grow. Timing varied with machine load, so the decision rests on query counts and equal results, not a claimed latency improvement.

Filtering, full task search, clocks, placement reconciliation, and response shapes remain unchanged. No caching, pagination, new database adapter, or schema migration was needed.

## Local Task reads

The PWA and Android rebuild a local plan from confirmed records and pending changes. After replay, `src/lib/offline/task-reads.ts` groups Project members and blocked Tasks. Projects can return summaries immediately. Detail views also group labels and both dependency directions. Placement and queue-owner checks share schedule and daily hide lookups. All indexes expire with the view.

Median milliseconds for a local read on one development machine, before → after. Each fixture had one Project, all Tasks open and linked, one dependency per pair, and no pending changes.

| Tasks | Chromium Projects | Chromium Backlog | Android Projects | Android Backlog |
| ---: | ---: | ---: | ---: | ---: |
| 300 | 7.7 → 4.4 | 16.0 → 13.9 | 78 → 59 | 138 → 124 |
| 600 | 17.9 → 7.2 | 35.3 → 25.8 | 195 → 137 | 296 → 249 |

At 600 Tasks, counting filter and iteration visits to membership and dependency rows gave 720,600 → 900 for Projects and 720,600 → 1,800 for Backlog. This excludes sorting. Project member order and blocked counts matched.

Each comparison alternated implementations after five warm-ups per version. Chromium measured IndexedDB through projection and response serialization (25 samples). The API 26 emulator measured SQLite through QuickJS and native JSON decoding in `Offline.view` (13 samples). Timings exclude UI rendering and network access. Serialized snapshots matched across seven views at both sizes. Device performance varies.

## Quick-add drafts

Now uses one QuickAdd component for its empty and populated states. Submission waits for enhancement to initialize; typing before hydration is retained. The field clears only after an explicit successful action result. When the offline planner is ready, a durable local save acknowledges the draft and sync can retry using its operation ID. A failed direct request keeps the draft and shows feedback. A pending request locks editing and duplicate submissions. Drafts survive reload within the browser tab using session storage. Rejected native form submissions return the entered title for rendering without JavaScript.

Regression: run `node tests/browser/quick-add.cjs` against a disposable server (`DATABASE_PATH=:memory: npm run dev -- --port 5197`) with Playwright available. It checks rejection, connection failure, retry, delayed responses, hydration, reload recovery, and the native form fallback.
