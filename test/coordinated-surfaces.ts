import type { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { IncomingMessage } from '../src/domain.js';
import type { ExecutionPort } from '../src/ports.js';
import { CodexFake } from './fakes.js';
import { dispatchWorker, testProject, tickWithDirectGroups } from './coordinated-runtime.js';

export { testProject };

export class SurfaceCodex extends CodexFake {
  private readonly coordinators = new Set<string>();
  override async createThread(input: Parameters<ExecutionPort['createThread']>[0]) {
    const id = await super.createThread(input);
    if (input.instructions.includes('\nProject role: coordinator.')) this.coordinators.add(id);
    return id;
  }
  override async startTurn(input: Parameters<ExecutionPort['startTurn']>[0]) {
    const id = await super.startTurn(input);
    if (this.coordinators.has(input.threadId)) this.complete(input.threadId, null);
    return id;
  }
}

export async function restoreSurface(loop: ControlPlaneRuntime, message: IncomingMessage) {
  if (message.chatType === 'p2p') {
    const worker = await dispatchWorker(loop, message.text.trim() || 'Handle attachment request', {
      requestId: `surface-${message.id}`,
      openGroup: true,
    });
    if (message.attachments.length) {
      const chatId = worker.chatId!;
      await loop.receive({ ...message, chatId, chatType: 'group' });
    }
  } else {
    await loop.receive(message);
  }
  await loop.tick();
}

export async function tickSurface(loop: ControlPlaneRuntime) {
  await tickWithDirectGroups(loop);
  await loop.tick();
}
