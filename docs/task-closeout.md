# Task completion ledger

Task completion in Agent Loop is a lightweight persistent ledger recorded in SQLite v4 (`actor_completions`). The control plane does not manage artifact scratch directories, run filesystem deletion jobs, or interrupt an active turn on completion.

## Completion action

Only the project coordinator can record completion of a Worker in its project. A final answer, idle state, pause, or failure does not automatically complete a Worker.

```json
{"action":"complete_task","requestId":"complete-123","taskId":"worker-task-id","outcome":"delivered","summary":"The agreed result was delivered","deliveryReferences":["https://example.test/result"]}
```

- `outcome` is `delivered` or `terminated`.
- `complete_task` persists the completion state, immutable completion history entry, current inbox sequence, and idempotent action receipt in a single SQLite transaction.
- Replaying the same `requestId` with identical arguments returns the original `{operationId, taskId}` receipt without duplicating history. Reusing the same `requestId` with different arguments is rejected.
- `complete_task` does not delete local files, dissolve task groups, or interrupt an in-flight turn. Native questions and approvals keep their existing routing and authorization rules.
- Workers cannot invoke `complete_task`.

## Visibility

- `{"action":"status"}` includes Worker completion ledger state (`completion`) subject to caller visibility: Workers see only their own task, while coordinators can inspect tasks across the project.
- The read-only dashboard displays current task status alongside completion history independently.

## Follow-up work

New continuation input (`user`, `agent_message`, or `reminder`) received after the recorded completion inbox sequence automatically reopens the same Worker and Thread while preserving its execution profile, task group, and prior completion history. Retries and historical pending inputs do not reopen completed work, and paused actors still require an explicit resume.

When a coordinator prefers to start a fresh Worker building on prior results, it can dispatch a new Worker with `predecessorTaskId`.
