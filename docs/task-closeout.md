# Task closeout

New Tasks receive a separate `artifacts-*` directory under their task data directory. Each input includes the current scope IDs and absolute paths in additional context. Stable Thread instructions describe their use without embedding the changing inventory. Execution cwd, original attachments and control records remain separate. Agents pass this path to supported output flags or TMPDIR. Runtime does not intercept arbitrary shell writes.

## Completion action

Only the project coordinator can record completion of its Worker. A final answer, idle state, pause or failure does not complete a Task.

```json
{"action":"complete_task","requestId":"complete-123","taskId":"worker-task-id","outcome":"delivered","summary":"The agreed result was delivered","deliveryReferences":["https://example.test/result"]}
```

Outcome is `delivered` or `terminated`. Completion stores the conclusion, immutable history and the current inbox sequence in one SQLite transaction. It does not seal scopes, create cleanup operations, delete files or interrupt execution. Native questions and approvals keep their existing delivery and authorization rules. The receipt is `{operationId, taskId}`. Repeating the same request returns the original receipt without recording another completion or closing later work. Reusing its request ID with different content fails.

`{"action":"status","section":"closeout"}` returns `lifecycle`, `completionHistory`, `scopes` and cleanup `operations`, with project pagination and caller visibility. Workers see their own ledger; coordinators can query project Tasks. The dashboard displays current work, completion history and resource cleanup independently.

## Explicit cleanup

Only the coordinator can request cleanup of its own scopes or a Worker in the same project, including a completed Worker. `scopeIds` is optional; omitting it selects all currently cleanable owned scopes of the target Task:

```json
{"action":"cleanup_artifacts","requestId":"cleanup-123","taskId":"worker-task-id"}
```

You can also supply explicit `scopeIds` when targeting specific scopes. The response includes `{operationId, taskId, cleanup}`. Each target reports `pending`, `protected` or `removed`, its reason, and directory and branch results. A receipt alone does not mean deletion succeeded. Scope identities and local branch identity are frozen when cleanup is accepted. New scopes cannot enter that operation.

Cleanup and execution admission are mutually exclusive. New input is saved while cleanup owns admission, then delivered when its result is known. Running execution, unresolved delivery, native requests and process use keep cleanup pending. Persisted historical scopes holding an `undelivered` artifact remain protected. These blocked results do not prevent later inputs from continuing the Worker. Explicit cleanup progresses during polling and restart without creating model input or interrupting execution.

## Deletion boundaries

Deletion checks physical directory and ancestor identities, persisted artifact identities, Git identity, the frozen local branch head and branch incarnation, other Task references and process use. A replacement file or recreated branch cannot inherit an earlier delivery or cleanup decision. Local lsof checks cwd and open files. An unavailable or incomplete probe stays pending. Artifact deletion uses a persisted disposal path so interrupted removal can resume without adopting replacement contents. A containing resource waits until every nested scope has been removed, then rechecks absence at its original and disposal locations, including locations inside a relocated parent.

Historical enrolled worktrees retain branch ownership checks against physical reflog creation identity, frozen branch head and Git registration. Shared project roots, original inputs, project records, other Tasks and unknown or active use stay protected. Cleanup never stops deployed services, dissolves groups, deletes remote branches or scans historical resources.

## Follow-up work

New user input or an Agent message continues the same Worker and Thread. The task, execution profile, group and prior completion history stay intact. Only an accepted input after the completion inbox sequence reopens current work; retries and historical pending rows do not. Pause still requires explicit operator resume.

After cleanup removes a Task's default artifact scope, Runtime automatically provisions a fresh default `artifacts-*` scope under the task data directory before starting or steering the next turn, and supplies its new scope ID and path in additional context. The coordinator may choose a new task with `predecessorTaskId` when the work calls for it.

## Upgrade behavior

Before recovery, the Runtime turns each old completion into a historical record and records the existing inbox sequence. Explicit old cleanup remains recoverable. An old implicit completion cleanup is retained as evidence and stops deleting. Untouched scopes are unsealed when their physical identity matches. Interrupted disposal paths and partial worktree removal keep their frozen identities and results.

## Verification

Run `npm run verify:closeout` for disposable Runtime acceptance with real SQLite, filesystem, Git and child-process usage checks. Model and Feishu interfaces are controlled substitutes. Adapter protocol tests separately check that usage probes never resume a retained Thread.
