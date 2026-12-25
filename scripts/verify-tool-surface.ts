import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { agyCoordinatorHostTools, agyWorkerHostTools } from '../src/adapters/agy-mcp.js';
import { coordinatorProjectTools, workerProjectTools } from '../src/adapters/codex.js';
import {
  coordinatorHostToolNames,
  coordinatorToolCallSchema,
  projectToolCallSchema,
  workerHostToolNames,
  workerToolCallSchema,
} from '../src/tools.js';

const baseline = {
  tools: 4,
  actions: 21,
  projectActionInputSchemaChars: 9_496,
  inputSchemasOnlyChars: 10_678,
  fullDynamicToolsChars: 12_333,
};

const deletedToolsAndActions = [
  'project_action',
  'list_reminders',
  'create_business_task',
  'assign_business_task',
  'set_business_task_lifecycle',
  'complete_task',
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

const coordinatorToolNames = coordinatorToolCallSchema.options.map(option => option.shape.tool.value);
const workerToolNames = workerToolCallSchema.options.map(option => option.shape.tool.value);
const allToolNames = projectToolCallSchema.options.map(option => option.shape.tool.value);

assert.deepEqual(coordinatorToolNames, [...coordinatorHostToolNames]);
assert.deepEqual(workerToolNames, [...workerHostToolNames]);
assert.deepEqual(allToolNames, [...coordinatorHostToolNames]);
assert.equal(coordinatorToolNames.length, 8);
assert.equal(workerToolNames.length, 3);

assert.deepEqual(coordinatorProjectTools.map(tool => tool.name), [...coordinatorHostToolNames]);
assert.deepEqual(workerProjectTools.map(tool => tool.name), [...workerHostToolNames]);
assert.deepEqual(agyCoordinatorHostTools.map(tool => tool.name), [...coordinatorHostToolNames]);
assert.deepEqual(agyWorkerHostTools.map(tool => tool.name), [...workerHostToolNames]);

const coordinatorFullJson = JSON.stringify(coordinatorProjectTools);
const workerFullJson = JSON.stringify(workerProjectTools);
const coordinatorSchemasOnlyJson = JSON.stringify(coordinatorProjectTools.map(tool => tool.inputSchema));
const workerSchemasOnlyJson = JSON.stringify(workerProjectTools.map(tool => tool.inputSchema));

for (const deleted of [...deletedToolsAndActions, 'ensure_workspace', 'unassigned_intakes']) {
  assert.ok(!coordinatorFullJson.includes(`"${deleted}"`), `Coordinator schema still exposes ${deleted}`);
  assert.ok(!workerFullJson.includes(`"${deleted}"`), `Worker schema still exposes ${deleted}`);
}

for (const coordinatorOnly of ['send_group_message', 'manage_business_task', 'manage_worker', 'manage_decision', 'manage_project_rule']) {
  assert.ok(!workerFullJson.includes(`"${coordinatorOnly}"`), `Worker tool list leaked coordinator tool ${coordinatorOnly}`);
}

assert.ok(workerSchemasOnlyJson.length < 3_500, `Worker tool schemas too large: ${workerSchemasOnlyJson.length}`);

for (const promptPath of ['prompts/coordinator.md', 'prompts/worker.md']) {
  const content = await readFile(new URL(`../${promptPath}`, import.meta.url), 'utf8');
  for (const deleted of [...deletedToolsAndActions, 'ensure_workspace', 'workspace-client']) {
    assert.ok(!content.includes(deleted), `${promptPath} still references deleted tool/action ${deleted}`);
  }
}

const reductionPct = (next: number, prior: number) => Number(((1 - next / prior) * 100).toFixed(1));

process.stdout.write(JSON.stringify({
  baseline,
  coordinator: {
    tools: coordinatorProjectTools.length,
    toolNames: coordinatorToolNames,
    inputSchemasOnlyChars: coordinatorSchemasOnlyJson.length,
    fullDynamicToolsChars: coordinatorFullJson.length,
    inputSchemasReductionPct: reductionPct(coordinatorSchemasOnlyJson.length, baseline.inputSchemasOnlyChars),
    fullDynamicToolsReductionPct: reductionPct(coordinatorFullJson.length, baseline.fullDynamicToolsChars),
  },
  worker: {
    tools: workerProjectTools.length,
    toolNames: workerToolNames,
    inputSchemasOnlyChars: workerSchemasOnlyJson.length,
    fullDynamicToolsChars: workerFullJson.length,
    inputSchemasReductionPct: reductionPct(workerSchemasOnlyJson.length, baseline.inputSchemasOnlyChars),
    fullDynamicToolsReductionPct: reductionPct(workerFullJson.length, baseline.fullDynamicToolsChars),
  },
}, null, 2) + '\n');
