export interface ActorWakeup {
  advance(actorId: string): Promise<void>;
  flush(actorId: string): Promise<void>;
  retireGroup(actorId: string, chatId: string): Promise<void>;
}

export interface RuntimeLifecycle {
  isRunning(): boolean;
  isStarted(): boolean;
  isStopping(): boolean;
  isDraining?(): boolean;
}

export class KeyedLaneQueue {
  private readonly lanes = new Map<string, Promise<unknown>>();

  run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(action);
    this.lanes.set(key, next);
    void next.finally(() => {
      if (this.lanes.get(key) === next) this.lanes.delete(key);
    }).catch(() => undefined);
    return next;
  }

  has(key: string): boolean {
    return this.lanes.has(key);
  }

  get size(): number {
    return this.lanes.size;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.lanes.values()]);
  }
}
