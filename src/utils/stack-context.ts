import { AsyncLocalStorage } from 'node:async_hooks';

export interface StackOutputBuffer {
  lines: string[];
}

const outputBufferStore = new AsyncLocalStorage<StackOutputBuffer>();

export async function runStackBuffered<T>(
  fn: () => Promise<T>
): Promise<{ lines: string[] } & ({ ok: true; result: T } | { ok: false; error: unknown })> {
  const buffer: StackOutputBuffer = { lines: [] };
  return outputBufferStore.run(buffer, async () => {
    try {
      const result = await fn();
      return { ok: true, result, lines: buffer.lines };
    } catch (error) {
      return { ok: false, error, lines: buffer.lines };
    }
  });
}

export function getCurrentStackOutputBuffer(): StackOutputBuffer | undefined {
  return outputBufferStore.getStore();
}
