/// <reference types="node" />

import { beforeEach, onTestFailed, onTestFinished } from 'vite-plus/test';

/**
 * Buffers direct stream writes per test and replays them on failure. One buffer per worker: tests
 * in a file must run serially.
 */

export type StreamName = 'stdout' | 'stderr';

export interface CapturedWrite {
  readonly stream: StreamName;
  readonly chunk: string | Uint8Array;
  readonly encoding: BufferEncoding | undefined;
  readonly text: string;
}

export interface FenceableStream {
  write(chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean;
}

export interface StreamFence {
  attach(stream: FenceableStream, name: StreamName): void;
  begin(): void;
  finish(): void;
  replay(label?: string): void;
  buffered(): readonly CapturedWrite[] | undefined;
  capturing(): boolean;
}

const isBufferEncoding = (value: unknown): value is BufferEncoding => typeof value === 'string';

const render = (chunk: string | Uint8Array, encoding: BufferEncoding | undefined): string => {
  if (typeof chunk !== 'string') return Buffer.from(chunk).toString('utf8');
  if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'utf-8') {
    return Buffer.from(chunk, encoding).toString('utf8');
  }
  return chunk;
};

export function createStreamFence(): StreamFence {
  const originals = new Map<StreamName, FenceableStream['write']>();

  let capturing = false;
  let captured: CapturedWrite[] | undefined;

  const writeThrough = (write: CapturedWrite): void => {
    const original = originals.get(write.stream) ?? originals.values().next().value;
    if (write.encoding === undefined) original?.(write.chunk);
    else original?.(write.chunk, write.encoding);
  };

  return {
    attach(stream, name) {
      const original = stream.write.bind(stream);
      originals.set(name, original);

      stream.write = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown) => {
        if (!capturing) {
          return original(chunk, encoding, callback);
        }
        const enc = isBufferEncoding(encoding) ? encoding : undefined;
        (captured ??= []).push({ stream: name, chunk, encoding: enc, text: render(chunk, enc) });
        // A caller may be awaiting the write callback, so it must still be called.
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') {
          (done as () => void)();
        }
        return true;
      }) as FenceableStream['write'];
    },

    begin() {
      capturing = true;
      captured = [];
    },

    finish() {
      capturing = false;
    },

    replay(label) {
      if (captured === undefined || captured.length === 0) return;
      const pending = captured;
      // Clear before writing so a second replay cannot print the same lines twice.
      captured = [];
      if (label !== undefined) {
        writeThrough({
          stream: 'stderr',
          chunk: `stderr | ${label}\n`,
          encoding: undefined,
          text: '',
        });
      }
      for (const write of pending) writeThrough(write);
    },

    buffered() {
      return captured;
    },

    capturing() {
      return capturing;
    },
  };
}

export function streamFenceDisabled(env: Record<string, string | undefined>): boolean {
  return env['CDKD_TEST_STREAM_PASSTHROUGH'] === '1';
}

const INSTALLED_KEY = '__cdkd_stream_fence__';

export function activeStreamFence(): StreamFence | undefined {
  return (globalThis as Record<string, unknown>)[INSTALLED_KEY] as StreamFence | undefined;
}

export function installStreamFence(): void {
  if (streamFenceDisabled(process.env)) return;

  const host = globalThis as Record<string, unknown>;
  let fence = host[INSTALLED_KEY] as StreamFence | undefined;
  if (fence === undefined) {
    fence = createStreamFence();
    host[INSTALLED_KEY] = fence;
    fence.attach(process.stdout, 'stdout');
    fence.attach(process.stderr, 'stderr');
  }

  const installed = fence;
  beforeEach(() => {
    installed.begin();
    // Vitest runs onTestFinished before onTestFailed, so finish() must keep the buffer.
    onTestFinished(() => installed.finish());
    onTestFailed((context) => {
      installed.replay(context.task.fullName);
    });
  });
}
