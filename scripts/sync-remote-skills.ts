import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { loadConfigWithoutPromptFileValidation } from '../src/config.js';
import { sshEndpointForNode } from '../src/control/remote-sync.js';
import { checkRemoteNodeSkills, DEFAULT_SYNCED_SKILLS, syncRemoteNodeSkills } from '../src/control/skill-sync.js';

async function main(): Promise<void> {
  const args = parseArgs({
    options: {
      config: { type: 'string', default: 'config.json' },
      node: { type: 'string' },
      skills: { type: 'string' },
      check: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  });
  const config = await loadConfigWithoutPromptFileValidation(resolve(args.values.config));
  const configuredNodes = config.execution.nodes ?? {};
  const targetNames = args.values.node
    ? [args.values.node.trim()]
    : Object.keys(configuredNodes);
  if (targetNames.length === 0) {
    process.stdout.write(JSON.stringify({ ok: true, nodes: [], note: '未配置任何远端执行节点' }, null, 2) + '\n');
    return;
  }
  const skills = args.values.skills
    ? args.values.skills.split(',').map(s => s.trim()).filter(Boolean)
    : [...DEFAULT_SYNCED_SKILLS];

  const results = [];
  for (const name of targetNames) {
    const node = configuredNodes[name];
    if (!node) throw new Error(`未找到远端执行节点配置：${name}`);
    const endpoint = sshEndpointForNode(node);
    if (args.values.check) {
      results.push(await checkRemoteNodeSkills({ nodeName: name, endpoint, skills }));
    } else {
      results.push(await syncRemoteNodeSkills({ nodeName: name, endpoint, skills, forceAll: args.values.force }));
    }
  }
  const allOk = results.every(item => item.ok);
  process.stdout.write(JSON.stringify({ ok: allOk, mode: args.values.check ? 'check' : 'sync', results }, null, 2) + '\n');
  if (!allOk) process.exitCode = 1;
}

main().catch(err => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
