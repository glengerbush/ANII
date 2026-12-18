# Local AI capture and plan checks

ANII uses llama.cpp's OpenAI-compatible API: `/v1/models` for discovery and streamed `/v1/chat/completions` for generation. Capture requires native tools and structured JSON. Configure the server URL and model in Settings; a single available model is displayed without a selector. Model loading, memory residency, context capacity, and thinking are server settings.

Existing installation and backup settings are migrated to `ai_url`; obsolete provider and memory controls are removed. Fresh installs suggest the alias `qwen3.6-35b-a3b`. Set the alias your server actually exposes. See the [P100 operations guide](../deploy/coolify/LLAMA-P100.md).

Capability/connection/timeout errors retain the saved message. Retry AI uses that message and current settings. Check plan reports completion, including zero concerns, and keeps deterministic deadline results when AI fails.

When a proposed assignment would put a dismissed Task back in Now, the preview names the affected recipients. A dismissal that arrives after the preview requires a fresh review before approval.

Plan suggestions identify their task. Keep/Move resolves only that suggestion after a successful save; failed saves retain it. Adding a missing deadline or early-start task refreshes deadline lists without clearing other suggestions. AI concerns carry a classified basis: missing-estimate-only concerns are discarded, and blocking, capacity, deadline, and priority concerns require corresponding plan facts. Missing estimates do not establish overcapacity; capacity checks use known planned duration, not the entire task's remaining effort.

Browser regression: start a disposable server with `DATABASE_PATH=:memory: npm run dev -- --port 5197`, then run `node tests/browser/plan-suggestions.cjs` with Playwright and Chromium installed (or `NODE_PATH` pointing to a bundled Playwright installation). The test fixes AI output and exercises real choice actions and database changes; it does not measure live-model quality.

Chat now includes up to 12 recent messages and proposal outcomes, within a 12,000-character history budget. It does not load the entire task database into each prompt. The model chooses read-only tools:

- `search_tasks`: literal word search in task titles/notes; project ID and open/completed/blocked/all filters; up to 10 compact results, offset pagination.
- `get_tasks`: details for up to 8 IDs; notes capped at 2,000 characters with a truncation flag.
- `get_dependencies`: prerequisites/dependents for up to 8 IDs, 20 edges per direction with truncation flags.
- `search_projects` / `search_profiles`: find project and user IDs by name, 20 results with offset pagination.
- `search_chat_history`: older message snippets and proposal outcomes, up to 10 results with cursor pagination.

Search uses bounded SQLite lexical `LIKE` queries, with literal wildcard escaping. This keeps the local schema and backup format simple; it is not semantic search, embeddings, or an FTS index. Each query intersects its words; the model can try alternative wording. Returned snippets center on matched text.

Capture has at most four lookup rounds, eight calls per round, 40,000 characters of conversation context, and the saved Settings timeout across the whole run. Independent calls run together; identical validated arguments reuse cached results. Individual tool output is capped at 4,500 characters with visible truncation. The current message is limited to 12,000 characters for AI processing (longer messages remain saved). Project hints include up to 40 names. If a lookup or context limit prevents a reliable answer, the model must ask for clarification rather than guess.

The application streams actual request/tool events, elapsed time, and any `delta.reasoning_content` text the selected model emits. Thinking is expandable and labeled as model-generated text; availability depends on the model. ANII does not invent progress percentages or expose an internal application reasoning trace. It uses the server’s configured thinking mode. Disconnecting aborts provider work; the database restore gate remains held until that work settles.

## Reviewable change sets

Web and Android use the same [Check plan review](../src/lib/server/plan-check.ts). Each choice must match the plan, Profile, calendar day, Task and revisions captured before the model ran. Daily capacity, deadline buffer and current priorities must still match. Appearance changes preserve suggestions. A successful web choice advances the revision for the remaining suggestions.

When a Capture proposal needs another review, the server returns HTTP 409 with `reviewRequired` containing the proposal ID and the current preview payload. This includes earlier standalone proposals edited after another device opened them. The client updates that proposal on the current history page. The user must approve again before any writes apply.

Capture can create projects and tasks, edit existing tasks, and add/remove required dependencies. Editable fields are title, notes (`details`), duration, due date, remaining effort, lead time, project labels, start date/assignment, and open/completed state. Creator and audit timestamps remain app-managed.

```json
{
  "message": "Create Renovation and update the shelf task.",
  "projects": [{"ref": "renovation", "name": "Renovation"}],
  "tasks": [{"ref": "prepare", "title": "Prepare materials", "projectIds": ["renovation"]}],
  "updates": [{"id": 42, "changes": {
    "title": "Build the shelf",
    "projectIds": ["renovation"],
    "schedule": {"startDate": "2026-12-01", "assigneeId": 1},
    "remainingEffortMinutes": 90
  }}],
  "dependencies": [{"task": 42, "prerequisite": "prepare"}],
  "removeDependencies": []
}
```

Omitted fields stay unchanged; null clears optional fields. `projectIds` replaces the complete label list; an empty list clears it. A schedule contains a start date and user ID; null `assigneeId` means Everyone. Null `schedule` means No one/unscheduled. Existing dates and assignments are preserved unless changed explicitly; newly assigned unscheduled tasks start today. Date-only scheduling defaults to the current user. Completion and assignment use the same Planning operations as manual edits.

Existing numeric task IDs must be verified through task lookups. Project/user IDs come from supplied context or lookups; new project/task references are local strings. Dependency `task` depends on `prerequisite`; both can reference new or existing tasks. Limits per proposal: 10 projects, 10 new tasks, 20 edited tasks, 20 added links, and 20 removed links. Ambiguous requests produce a clarification with no changes. Truncated notes must not be reconstructed or appended to from partial text.

Nothing applies until **Accept changes**. Web and Android show server-generated field changes, including before/after values. Older clients must reload/update before accepting version-3 proposals. ANII validates references, values, duplicate project names, and dependency cycles, then revalidates at acceptance. If a referenced task, project, assignee, or reviewed relationship changes, ANII keeps the proposal pending. For changes that still validate, it refreshes the preview and requires approval of that specific revision. Projects, task edits/creation, and dependency changes apply in one transaction; any failure rolls everything back. Dismissing leaves data untouched. Older standalone and task/dependency-only proposals remain supported.

For transport/UI verification without a model, run `node tests/fixtures/ai/mock-llama.mjs` and point a disposable test database's AI server URL at `http://127.0.0.1:11435`. The fixture emits thinking, a lookup, a task/dependency proposal, and zero-concern plan checks. It is not evidence of live-model extraction quality.

For project creation and task-edit review coverage, run `node tests/browser/ai-task-edits.cjs` against a disposable server on port 5197. It starts its own mock on port 11436 and verifies real lookups, streaming, before/after review, narrow-screen layout, old-client protection, and saved changes.

API reference: [tested llama.cpp server](https://github.com/ggml-org/llama.cpp/blob/7fe450e19305b828c199d602c23a8337aaa1f03b/tools/server/README.md).
