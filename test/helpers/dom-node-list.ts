export class MockNodeList<T> implements Iterable<T> {
  private readonly items: T[];
  [index: number]: T;

  constructor(items: readonly T[] = []) {
    this.items = [...items];
    for (let index = 0; index < this.items.length; index++) {
      this[index] = this.items[index]!;
    }
  }

  get length(): number {
    return this.items.length;
  }

  item(index: number): T | null {
    return this.items[index] ?? null;
  }

  forEach(callback: (value: T, index: number, list: MockNodeList<T>) => void, thisArg?: unknown): void {
    this.items.forEach((value, index) => callback.call(thisArg, value, index, this));
  }

  [Symbol.iterator](): Iterator<T> {
    return this.items[Symbol.iterator]();
  }
}
