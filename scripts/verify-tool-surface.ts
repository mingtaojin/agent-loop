import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { coordinatorProjectTools, workerProjectTools } from '../src/adapters/codex.js';
import { coordinatorActionSchema, workerActionSchema, projectActionSchema } from '../src/project.js';

const baselineTotalSchemaChars = 11_091;
const baselineProjectActionChars = 9_553;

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
] as const;

const expectedCoordinatorActions = [
  'cancel_reminder',
  'cleanup_artifacts',
  'complete_task',
  'dispatch',
  'open_group',
  'record',
  'schedule_reminder',
  'set_business_task_lifecycle',
  'status',
];

const expectedWorkerActions = [
  'cancel_reminder',
  'open_group',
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
assert.deepEqual(workerProjectTools.map(tool => tool.name), ['project_action', 'send_agent_message', 'send_group_message']);

const coordinatorJson = JSON.stringify(coordinatorProjectTools);
const workerJson = JSON.stringify(workerProjectTools);
const workerActionSchemaJson = JSON.stringify(workerProjectTools[0]?.inputSchema);
const coordinatorActionSchemaJson = JSON.stringify(coordinatorProjectTools[0]?.inputSchema);

for (const deleted of [...deletedActions, 'ensure_workspace', 'unassigned_intakes']) {
  assert.ok(!coordinatorJson.includes(`"${deleted}"`), `Coordinator schema still exposes ${deleted}`);
  assert.ok(!workerJson.includes(`"${deleted}"`), `Worker schema still exposes ${deleted}`);
}

for (const coordinatorOnly of ['dispatch', 'set_business_task_lifecycle', 'complete_task', 'cleanup_artifacts']) {
  assert.ok(!workerActionSchemaJson.includes(`"${coordinatorOnly}"`), `Worker schema leaked coordinator action ${coordinatorOnly}`);
}

assert.ok(workerActionSchemaJson.length < 2_200, `Worker project_action schema too large: ${workerActionSchemaJson.length}`);

for (const promptPath of ['prompts/coordinator.md', 'prompts/worker.md']) {
  const content = await readFile(new URL(`../${promptPath}`, import.meta.url), 'utf8');
  for (const deleted of [...deletedActions, 'ensure_workspace', 'workspace-client']) {
    assert.ok(!content.includes(deleted), `${promptPath} still references deleted tool/action ${deleted}`);
  }
}

process.stdout.write(JSON.stringify({
  baseline: { tools: 4, actions: 21, projectActionSchemaChars: baselineProjectActionChars, totalToolsChars: baselineTotalSchemaChars },
  coordinator: {
    tools: coordinatorProjectTools.length,
    actions: coordinatorActions.length,
    projectActionSchemaChars: coordinatorActionSchemaJson.length,
    totalToolsChars: coordinatorJson.length,
  },
  worker: {
    tools: workerProjectTools.length,
    actions: workerActions.length,
    projectActionSchemaChars: workerActionSchemaJson.length,
    totalToolsChars: workerJson.length,
    projectActionReductionPct: Number(((1 - workerActionSchemaJson.length / baselineProjectActionChars) * 100).toFixed(1)),
    totalReductionPct: Number(((1 - workerJson.length / baselineTotalSchemaChars) * 100).toFixed(1)),
  },
}, null, 2) + '\n');
