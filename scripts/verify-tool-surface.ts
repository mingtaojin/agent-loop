import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { coordinatorProjectTools, workerProjectTools } from '../src/adapters/codex.js';
import { coordinatorActionSchema, workerActionSchema, projectActionSchema } from '../src/tools.js';

const baseline = {
  tools: 4,
  actions: 21,
  projectActionInputSchemaChars: 9_496,
  inputSchemasOnlyChars: 10_678,
  fullDynamicToolsChars: 12_333,
};

const deletedActions = [
  'list_reminders',
  'create_business_task',
  'assign_business_task',
  'allocate_artifacts',
  'register_artifact',
  'claim_intake',
  'plan_group_cleanup',
  'confirm_group_cleanup',
  'apply_group_cleanup',
  'rotate',
  'release_workspace',
  'control',
  'cleanup_artifacts',
  'open_group',
] as const;

const expectedCoordinatorActions = [
  'cancel_reminder',
  'complete_task',
  'dispatch',
  'record',
  'request_decision',
  'resolve_decision',
  'schedule_reminder',
  'set_business_task_lifecycle',
  'status',
];

const expectedWorkerActions = [
  'cancel_reminder',
  'record',
  'schedule_reminder',
  'status',
];

const coordinatorActions = coordinatorActionSchema.options.map(option => option.shape.action.value).sort();
const workerActions = workerActionSchema.options.map(option => option.shape.action.value).sort();
const allActions = projectActionSchema.options.map(option => option.shape.action.value).sort();

assert.deepEqual(coordinatorActions, expectedCoordinatorActions);
assert.deepEqual(workerActions, expectedWorkerActions);
assert.deepEqual(allActions, expectedCoordinatorActions);

assert.deepEqual(coordinatorProjectTools.map(tool => tool.name), ['project_action', 'send_agent_message', 'send_group_message']);
assert.deepEqual(workerProjectTools.map(tool => tool.name), ['project_action', 'send_agent_message']);

const coordinatorFullJson = JSON.stringify(coordinatorProjectTools);
const workerFullJson = JSON.stringify(workerProjectTools);
const coordinatorSchemasOnlyJson = JSON.stringify(coordinatorProjectTools.map(tool => tool.inputSchema));
const workerSchemasOnlyJson = JSON.stringify(workerProjectTools.map(tool => tool.inputSchema));
const coordinatorActionSchemaJson = JSON.stringify(coordinatorProjectTools[0]?.inputSchema);
const workerActionSchemaJson = JSON.stringify(workerProjectTools[0]?.inputSchema);

for (const deleted of [...deletedActions, 'ensure_workspace', 'unassigned_intakes']) {
  assert.ok(!coordinatorFullJson.includes(`"${deleted}"`), `Coordinator schema still exposes ${deleted}`);
  assert.ok(!workerFullJson.includes(`"${deleted}"`), `Worker schema still exposes ${deleted}`);
}

for (const coordinatorOnly of ['dispatch', 'set_business_task_lifecycle', 'complete_task', 'request_decision', 'resolve_decision']) {
  assert.ok(!workerActionSchemaJson.includes(`"${coordinatorOnly}"`), `Worker schema leaked coordinator action ${coordinatorOnly}`);
}
assert.ok(!workerFullJson.includes('"send_group_message"'), 'Worker tool list leaked send_group_message');

assert.ok(workerActionSchemaJson.length < 3_200, `Worker project_action schema too large: ${workerActionSchemaJson.length}`);

for (const promptPath of ['prompts/coordinator.md', 'prompts/worker.md']) {
  const content = await readFile(new URL(`../${promptPath}`, import.meta.url), 'utf8');
  for (const deleted of [...deletedActions, 'ensure_workspace', 'workspace-client']) {
    assert.ok(!content.includes(deleted), `${promptPath} still references deleted tool/action ${deleted}`);
  }
}

const reductionPct = (next: number, prior: number) => Number(((1 - next / prior) * 100).toFixed(1));

process.stdout.write(JSON.stringify({
  baseline,
  coordinator: {
    tools: coordinatorProjectTools.length,
    actions: coordinatorActions.length,
    projectActionInputSchemaChars: coordinatorActionSchemaJson.length,
    inputSchemasOnlyChars: coordinatorSchemasOnlyJson.length,
    fullDynamicToolsChars: coordinatorFullJson.length,
    projectActionReductionPct: reductionPct(coordinatorActionSchemaJson.length, baseline.projectActionInputSchemaChars),
    inputSchemasReductionPct: reductionPct(coordinatorSchemasOnlyJson.length, baseline.inputSchemasOnlyChars),
    fullDynamicToolsReductionPct: reductionPct(coordinatorFullJson.length, baseline.fullDynamicToolsChars),
  },
  worker: {
    tools: workerProjectTools.length,
    actions: workerActions.length,
    projectActionInputSchemaChars: workerActionSchemaJson.length,
    inputSchemasOnlyChars: workerSchemasOnlyJson.length,
    fullDynamicToolsChars: workerFullJson.length,
    projectActionReductionPct: reductionPct(workerActionSchemaJson.length, baseline.projectActionInputSchemaChars),
    inputSchemasReductionPct: reductionPct(workerSchemasOnlyJson.length, baseline.inputSchemasOnlyChars),
    fullDynamicToolsReductionPct: reductionPct(workerFullJson.length, baseline.fullDynamicToolsChars),
  },
}, null, 2) + '\n');
