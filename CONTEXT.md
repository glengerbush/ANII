# Domain glossary

## Profile

A named user/planning perspective selected without authentication. Anyone with server access may switch profiles.

## Task

A shared unit of work. Its content, dependencies, project labels, schedule, and completion state are shared across profiles.

## Schedule

A task’s single start date and assignee. Selecting another date or assignee replaces its schedule. A Schedule edit applies to the date and assignee shown when editing began. An intervening change requires review. Assignment changes save immediately, use today for unscheduled tasks, and retain existing start dates otherwise. Explicit assignment restores recipients’ visibility for the day. No one removes the schedule and all queue memberships, leaving the task in Backlog.

## Backlog order

A profile’s personal ordering of the full unfinished Backlog, with queued-up tasks above unqueued tasks and manual ordering within each group. Completing a neighboring Task leaves a valid move intact. A competing move of the same Task requires review. Each profile orders the shared tasks independently. The relative order of Queue tasks is shared with Now, so reordering in either view updates both.

## Queued up

A task included in the current profile’s Now view, whether in Focus or Queue. “Queue up” adds it to Now and places it at the bottom of the queued-up Backlog group, directly above unqueued tasks. It assigns unassigned work to the current profile, preserves assignment to that profile, and changes assignment to Everyone when the task belonged to another profile. Everyone stays shared. Queue up advances a future start date to today and clears only the acting profile’s daily dismissal.

When a task is visible in another profile’s personal Now queue, the app replaces “Queue up” with a read-only label such as “Sam’s queue”. Change the assignment explicitly to share or transfer it. Future tasks and tasks the assignee dismissed today still offer “Queue up”.

## Unqueue

A profile-specific dismissal that moves a task to the top of that profile’s unqueued Backlog group and hides it from Now for the current calendar date. Its shared Schedule remains unchanged.

## Everyone

An assignment shared by all profiles, including profiles created later. It is distinct from an unscheduled task.

## Now

The current profile’s unfinished tasks whose start dates have arrived, including Everyone assignments. It follows the actual calendar date in the configured timezone. Manual additions start today and remain until completed.

## Focus and Queue

A profile’s personal placement and ordering of eligible work. Focus holds up to three priorities with its own order; other work is in Queue, whose order is shared with Backlog. Unfinished placement and ordering carry forward as dates advance; returning tasks retain their Focus preference when capacity allows.

## Hidden for the day

A profile-specific dismissal from Now for one calendar date. It leaves the schedule and other profiles unchanged; the task returns the next day if still eligible.

## Calendar

Week and month views of task start dates. A profile filter includes that profile’s tasks plus Everyone assignments; the Everyone filter includes all assignments.

## Completion

Shared completion removes a task from every profile’s Now queue. Completion history records the actual completion date for the acting profile and other profiles where the task was visible. Reopening clears that attribution and makes an eligible scheduled task available again.

## Chore occurrence

One outstanding item per Chore. Each scheduled date adds to its count once. Checking it off clears the dates seen by the person completing it and advances the rotation once. Dates accrued later belong to the next turn. If the count differs for the same dates or someone undid a check, the earlier check needs review. A pause or rule edit keeps dates through the day of the action. Later dates follow the new rule, even when another device has already read ahead.

## Pending change

A change saved on this device that the server has yet to confirm. A change that needs review, including one too large to sync, stays on the device and holds back only the changes that depend on it.

## Pending change review

A decision about one Pending change and the related work it affects. A change to the people, names, or retry date shown for that decision requires a fresh review.

## Project

A shared label for Tasks. Each Project has its own shared order, independent of other Projects containing the same Task. Removing a Project leaves its Tasks in Backlog. A completed Project keeps its existing Tasks. Reopen it before adding a new Task or attaching another existing Task. If an offline Task cannot be created in its original Project, its author can save it without a Project or choose another active one. Two Projects with the same name are distinct until someone explicitly chooses to reuse the existing Project.

## Save as new

One recovery decision for a Task deleted elsewhere. It preserves the latest local edits in a single new Task, carries over unambiguous pending actions, and leaves uncertain actions for review.
