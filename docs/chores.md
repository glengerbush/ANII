# Recurring chores

Chores are shared schedules, separate from tasks and their queues. Manage them from **Chores**; **Now** shows overdue/today chores assigned to the active profile or Everyone, between Focus and Queue.

## Scheduling

Choose a start date and repeat every 1–1000 days, weeks, months, or years. Presets include weekdays, fortnightly, twice a month (1st/15th), and quarterly. Six-month intervals give twice-yearly schedules. Optional weekdays, month days, and months intersect; clear a filter to remove that restriction.

Weeks start Monday. Weekly schedules without selected weekdays use the start weekday. Monthly/yearly schedules without selected month days use the start day; yearly schedules without selected months use the start month. Missing calendar dates are skipped (January 31 does not become February 28); choose **Last day** for month-end behavior. Date calculations use the server's configured calendar date, independent of daylight-saving hour changes.

## Outstanding work and rotation

Each schedule has at most one outstanding occurrence. Every new scheduled date increases its count, displayed as ×2, ×3, etc. The oldest due date and current assignee remain unchanged. Completing once clears the entire accumulated count and advances the rotation once. The next occurrence arrives on its next scheduled date, assigned to the next person. No background job is needed: reads and mutations materialize all dates since the last check.

No selected assignees means Everyone: all profiles see the same occurrence; one completion clears it for everyone. Multiple assignees form an ordered rotation. Reassignment moves the current outstanding occurrence, including its accumulated count, without changing the schedule's rotation order or advancing its turn.

Removing a profile preserves the next surviving participant in the rotation. If that profile owned the outstanding occurrence, everyone can see and finish it. Open the updated occurrence before checking it off.

Schedule edits apply from tomorrow and preserve outstanding dates and assignments. Pause stops new occurrences while keeping unfinished work. Resume skips dates spent paused and counts today only if it matches and has yet to be counted. Pausing and resuming after a check-off on the same day leaves that occurrence complete. Undo restores the count and rotation until a newer occurrence exists.

An offline reassignment follows the entire outstanding turn if another device only accrued more dates. A changed owner, rule, rotation, or inconsistent count requires review. Undo after an offline pause or schedule edit checks the original completed occurrence. If the check-off itself is pending, Undo still requires confirmation that this device made it.

Chores lists active schedules first, then paused schedules. The history shows the latest 100 completions. Pending completions use the local action order so the newest turn appears first even after restarting offline.

## Implementation and data

[Local Chore reads](../src/lib/offline/chore-reads.ts) select visible occurrences before attaching Notes and Profile names. Now skips completed turns. Chores includes the latest 100 completions and groups each rotation once per view.

- The server, PWA and Android planner share calendar rules, date accumulation, pause and resume boundaries, and rotation in `src/lib/domain/chores.ts`.
- `src/lib/server/chores.ts` stores changes transactionally and checks revisions. If an offline check-off arrives after more dates accrue, it splits the newer dates into the next turn. A mismatch in the count through the checked date, or an intervening undo, requires review before rotation.
- `src/lib/server/chore-actions.ts`: shared web/Android mutation boundaries and profile/date guards.
- `chores`, `chore_assignees`, `chore_occurrences`: additive SQLite migration; existing database receives a pre-migration backup.
- JSON and SQLite backups include all chore state; pre-chores backups restore with empty chore tables.
- A device reading ahead cannot lock in future dates under the old rule. If the open turn and count still agree, a delayed pause or edit recalculates only the dates after the action day. A conflicting check, undo or reassignment requires review. Retrying a reviewed edit uses the new review day.
- Native Android uses the same server loaders/actions through `/api/mobile/chores`. Chore creation/editing is native Compose, including date selection, presets, filters, and ordered rotation.

Tests cover recurrence boundaries, accrued counts, completion/undo, assignments, stale requests, migration, backup restore, and native API parity. Android instrumentation covers creating and completing a chore from Now; web browser checks cover create/edit controls, reassignment, pause/resume, completion, undo, responsive layout, and Now section placement.
