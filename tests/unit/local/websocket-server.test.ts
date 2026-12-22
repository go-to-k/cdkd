/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { attachWebSocketServer, type AttachOptions } from '../../../src/local/websocket-server.js';
// Namespace import so `vi.spyOn` intercepts the export production reads through its own namespace
// import.
import * as websocketBody from '../../../src/local/websocket-body.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import type { DiscoveredWebSocketApi } from '../../../src/local/websocket-route-discovery.js';
import type { ContainerPool, ContainerHandle } from '../../../src/local/container-pool.js';

vi.mock('../../../src/local/rie-client.js', async () => {
  const queue: Array<{ payload: unknown; raw: string }> = [];
  return {
    invokeRie: vi.fn(async () => {
      if (queue.length === 0) return { payload: {}, raw: '{}' };
      return queue.shift()!;
    }),
    waitForRieReady: vi.fn(async () => undefined),
    __queueInvokeResult: (payload: unknown) =>
      queue.push({ payload, raw: typeof payload === 'string' ? payload : JSON.stringify(payload) }),
    __resetQueue: () => {
      queue.length = 0;
    },
  };
});

const rieModule = (await import('../../../src/local/rie-client.js')) as unknown as {
  invokeRie: ReturnType<typeof vi.fn>;
  __queueInvokeResult: (payload: unknown) => void;
  __resetQueue: () => void;
};

function buildFakePool(): ContainerPool {
  const acquire = vi.fn(
    async (logicalId: string): Promise<ContainerHandle> => ({
      logicalId,
      containerId: 'cid-' + logicalId,
      containerName: 'name-' + logicalId,
      hostPort: 9999,
      containerHost: '127.0.0.1',
      stopLogStream: () => undefined,
    })
  );
  const release = vi.fn();
  const dispose = vi.fn(async () => undefined);
  return { acquire, release, dispose } as unknown as ContainerPool;
}

function buildApi(routes: Array<{ routeKey: string; lambda?: string }>): DiscoveredWebSocketApi {
  return {
    apiLogicalId: 'WsApi',
    apiStackName: 'S',
    declaredAt: 'S/WsApi',
    routeSelectionExpression: '$request.body.action',
    stage: 'prod',
    routes: routes.map((r) => ({
      routeKey: r.routeKey,
      targetLambdaLogicalId: r.lambda ?? 'Handler',
      lambdaStackName: 'S',
      declaredAt: 'S/RouteFor' + r.routeKey,
    })),
  };
}

async function startTestServer(opts: {
  apis: AttachOptions['apis'];
  pool: ContainerPool;
}): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const attached = attachWebSocketServer({
    httpServer: server,
    apis: opts.apis,
    pool: opts.pool,
    rieTimeoutMs: 2000,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    close: async () => {
      await attached.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

function openWebSocket(port: number, path: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function awaitMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    ws.once('message', (msg) => resolve(msg.toString('utf-8')));
  });
}

function awaitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf-8') }));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('attachWebSocketServer end-to-end', () => {
  beforeAll(() => {
    rieModule.__resetQueue();
  });
  beforeEach(() => {
    rieModule.__resetQueue();
    rieModule.invokeRie.mockClear();
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });

  it('admits the client when $connect Lambda returns statusCode: 200', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });

    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$connect' }]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(1);
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });

  it('denies the client when $connect Lambda returns non-2xx', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 401 });

    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$connect' }]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      const closure = await awaitClose(ws);
      expect(closure.code).toBe(1008);
    } finally {
      await close();
    }
  });

  it('rejects upgrades on unknown paths with HTTP 404', async () => {
    rieModule.__resetQueue();
    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$connect' }]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/wrong`);
        ws.on('open', () => reject(new Error('upgrade should have failed')));
        ws.on('error', () => resolve());
        ws.on('unexpected-response', () => resolve());
        ws.on('close', () => resolve());
      });
    } finally {
      await close();
    }
  });

  it('dispatches messages to $default when selection-expression value misses', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });
    rieModule.__queueInvokeResult({});

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$default', lambda: 'DefaultFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      ws.send(JSON.stringify({ action: 'unknown' }));
      await new Promise((r) => setTimeout(r, 100));
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(2);
      const lastCall = rieModule.invokeRie.mock.calls.at(-1) as any;
      expect(lastCall[2].requestContext.routeKey).toBe('$default');
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });

  it('dispatches messages to the matching custom route', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });
    rieModule.__queueInvokeResult({});

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: 'sendMessage', lambda: 'SendFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      ws.send(JSON.stringify({ action: 'sendMessage', text: 'hi' }));
      await new Promise((r) => setTimeout(r, 100));
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(2);
      const lastCall = rieModule.invokeRie.mock.calls.at(-1) as any;
      expect(lastCall[2].requestContext.routeKey).toBe('sendMessage');
      expect(lastCall[2].body).toContain('hi');
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });

  it('fires $disconnect Lambda on socket close', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });
    rieModule.__queueInvokeResult({});

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$disconnect', lambda: 'DisconnectFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      ws.close(1000, 'goodbye');
      await awaitClose(ws);
      await new Promise((r) => setTimeout(r, 100));
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(2);
      const lastCall = rieModule.invokeRie.mock.calls.at(-1) as any;
      expect(lastCall[2].requestContext.routeKey).toBe('$disconnect');
      expect(lastCall[2].requestContext.disconnectStatusCode).toBe(1000);
    } finally {
      await close();
    }
  });

  it('registry exposes the connection so @connections POST can reach it', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });

    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$connect' }]);
    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const attached = attachWebSocketServer({
      httpServer: server,
      apis: [{ api, apiPath: '/prod' }],
      pool,
      rieTimeoutMs: 2000,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const ws = await openWebSocket(port, '/prod');
      await new Promise((r) => setTimeout(r, 100));
      expect(attached.registry.size()).toBe(1);
      const entry = attached.registry.list()[0]!;
      const incoming = awaitMessage(ws);
      entry.socket.send('hello-from-management');
      expect(await incoming).toBe('hello-from-management');
      ws.close();
      await awaitClose(ws);
    } finally {
      await attached.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });

  it('denies $connect when handler returns Lambda error envelope (errorMessage without statusCode)', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({
      errorMessage: 'Cannot read properties of undefined',
      errorType: 'TypeError',
      stackTrace: ['at handler (/var/task/index.js:5:1)'],
    });

    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$connect' }]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      const closure = await awaitClose(ws);
      expect(closure.code).toBe(1008);
    } finally {
      await close();
    }
  });

  it('admits $connect when statusCode: 200 is present even alongside errorMessage', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({
      statusCode: 200,
      errorMessage: 'recoverable',
    });

    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$connect' }]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      await new Promise((r) => setTimeout(r, 50));
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });

  it('admits $connect with no statusCode / no errorMessage (lenient AWS default)', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({});

    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$connect' }]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      await new Promise((r) => setTimeout(r, 50));
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });

  it('admits clients when the API has no $connect route', async () => {
    rieModule.__resetQueue();

    const pool = buildFakePool();
    const api = buildApi([{ routeKey: '$default', lambda: 'DefaultFn' }]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      await new Promise((r) => setTimeout(r, 50));
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(0);
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });
});

describe('binary frame dispatch (B3 end-to-end)', () => {
  beforeEach(() => {
    rieModule.__resetQueue();
    rieModule.invokeRie.mockClear();
  });
  it('surfaces isBase64Encoded=true for binary message frames', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });
    rieModule.__queueInvokeResult({});

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$default', lambda: 'DefaultFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      const binaryPayload = Buffer.from([0xff, 0xfe, 0x80, 0x42, 0x00]);
      ws.send(binaryPayload, { binary: true });
      await waitFor(() => rieModule.invokeRie.mock.calls.length >= 2);
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(2);
      const messageCall = rieModule.invokeRie.mock.calls.at(-1) as any;
      const event = messageCall[2];
      expect(event.isBase64Encoded).toBe(true);
      expect(event.body).toBe(binaryPayload.toString('base64'));
      expect(Buffer.from(event.body, 'base64').equals(binaryPayload)).toBe(true);
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });

  it('surfaces isBase64Encoded=false for text frames (preserves pre-fix behavior)', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });
    rieModule.__queueInvokeResult({});

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$default', lambda: 'DefaultFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      ws.send('{"action":"unknown","text":"hello"}');
      await waitFor(() => rieModule.invokeRie.mock.calls.length >= 2);
      const messageCall = rieModule.invokeRie.mock.calls.at(-1) as any;
      expect(messageCall[2].isBase64Encoded).toBe(false);
      expect(messageCall[2].body).toBe('{"action":"unknown","text":"hello"}');
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });
});

describe('$connect-deny listener safety (B4 regression guard)', () => {
  beforeEach(() => {
    rieModule.__resetQueue();
    rieModule.invokeRie.mockClear();
  });
  it('does NOT dispatch messages sent after a $connect deny', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 403 });

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$default', lambda: 'DefaultFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });

    const bodySpy = vi.spyOn(websocketBody, 'bufferToBody');
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/prod`);
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => {
          for (let i = 0; i < 50; i += 1) {
            try {
              ws.send(`frame-${i}`);
            } catch {
              break;
            }
          }
          resolve();
        });
        ws.on('error', () => resolve());
        setTimeout(reject, 2000);
      });
      await awaitClose(ws);
      await new Promise((r) => setTimeout(r, 50));
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(1);
      const onlyCall = rieModule.invokeRie.mock.calls[0] as any;
      expect(onlyCall[2].requestContext.routeKey).toBe('$connect');
      expect(bodySpy).not.toHaveBeenCalled();
    } finally {
      bodySpy.mockRestore();
      await close();
    }
  });

  it('drops frames past MAX_PRE_VERDICT_FRAMES with a single warn on admit', async () => {
    rieModule.__resetQueue();

    let releaseConnect: (() => void) | null = null;
    rieModule.invokeRie.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        releaseConnect = r;
      });
      return { payload: { statusCode: 200 }, raw: '{"statusCode":200}' };
    });
    for (let i = 0; i < 100; i += 1) {
      rieModule.__queueInvokeResult({});
    }

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$default', lambda: 'DefaultFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    const warnSpy = vi.spyOn(ConsoleLogger.prototype, 'warn');
    try {
      const ws = await openWebSocket(port, '/prod');
      for (let i = 0; i < 150; i += 1) {
        ws.send(`frame-${i}`);
      }
      // Let the server receive all 150 frames before releasing the verdict.
      await new Promise((r) => setTimeout(r, 100));
      (releaseConnect as (() => void) | null)?.();
      await waitFor(() => rieModule.invokeRie.mock.calls.length >= 101);
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(101);
      const overflowWarns = warnSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('pre-verdict message buffer overflowed')
      );
      expect(overflowWarns).toHaveLength(1);
      expect(overflowWarns[0]![0]).toContain('api=S/WsApi');
      ws.close();
      await awaitClose(ws);
    } finally {
      warnSpy.mockRestore();
      await close();
    }
  });

  it('skips registration + $disconnect when client closes during $connect await', async () => {
    rieModule.__resetQueue();
    let releaseConnect: (() => void) | null = null;
    rieModule.invokeRie.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        releaseConnect = r;
      });
      return { payload: { statusCode: 200 }, raw: '{"statusCode":200}' };
    });

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$disconnect', lambda: 'DisconnectFn' },
    ]);
    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const attached = attachWebSocketServer({
      httpServer: server,
      apis: [{ api, apiPath: '/prod' }],
      pool,
      rieTimeoutMs: 2000,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const ws = await openWebSocket(port, '/prod');
      ws.close(1000, 'client-gone');
      await awaitClose(ws);
      await new Promise((r) => setTimeout(r, 50));
      (releaseConnect as (() => void) | null)?.();
      await new Promise((r) => setTimeout(r, 100));
      expect(attached.registry.size()).toBe(0);
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(1);
      const onlyCall = rieModule.invokeRie.mock.calls[0] as any;
      expect(onlyCall[2].requestContext.routeKey).toBe('$connect');
    } finally {
      await attached.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });
});

describe('per-connection dispatch serialization (M1)', () => {
  beforeEach(() => {
    rieModule.__resetQueue();
    rieModule.invokeRie.mockClear();
  });
  it('dispatches frames in arrival order for a single connection', async () => {
    rieModule.__resetQueue();
    rieModule.__queueInvokeResult({ statusCode: 200 });

    const startOrder: number[] = [];
    const endOrder: number[] = [];
    rieModule.invokeRie.mockImplementationOnce(async () => ({
      payload: { statusCode: 200 },
      raw: '{"statusCode":200}',
    }));
    const sleeps = [100, 50, 10];
    for (let i = 0; i < sleeps.length; i += 1) {
      const ms = sleeps[i]!;
      const idx = i;
      rieModule.invokeRie.mockImplementationOnce(async () => {
        startOrder.push(idx);
        await new Promise((r) => setTimeout(r, ms));
        endOrder.push(idx);
        return { payload: {}, raw: '{}' };
      });
    }

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$default', lambda: 'DefaultFn' },
    ]);
    const { port, close } = await startTestServer({
      apis: [{ api, apiPath: '/prod' }],
      pool,
    });
    try {
      const ws = await openWebSocket(port, '/prod');
      ws.send(JSON.stringify({ action: 'a', seq: 0 }));
      ws.send(JSON.stringify({ action: 'b', seq: 1 }));
      ws.send(JSON.stringify({ action: 'c', seq: 2 }));
      await waitFor(() => endOrder.length >= 3, 2000);
      expect(rieModule.invokeRie).toHaveBeenCalledTimes(4);
      expect(startOrder).toEqual([0, 1, 2]);
      expect(endOrder).toEqual([0, 1, 2]);
      ws.close();
      await awaitClose(ws);
    } finally {
      await close();
    }
  });
});

describe('graceful shutdown bounded drain (M3)', () => {
  // Must exceed the 5s socket-close timer plus `SHUTDOWN_DRAIN_MS`, and stay under the case
  // timeout, so assertions report.
  const HUNG_DISCONNECT_MS = 15_000;
  const CASE_TIMEOUT_MS = 25_000;
  // Keep above the 5s drain ceiling and below `CASE_TIMEOUT_MS`, so the assertion reports rather
  // than the runner.
  const CEILING_REPORT_MS = 15_000;

  beforeEach(() => {
    rieModule.__resetQueue();
    rieModule.invokeRie.mockClear();
  });
  it('logs a warn naming the leaking $disconnect count when drain times out', async () => {
    rieModule.__resetQueue();
    let disconnectSettled = false;
    rieModule.invokeRie.mockImplementation(async (_id: string, _meta: unknown, event: any) => {
      const routeKey = event?.requestContext?.routeKey;
      if (routeKey === '$connect') return { payload: { statusCode: 200 }, raw: '{}' };
      await new Promise((r) => setTimeout(r, HUNG_DISCONNECT_MS).unref?.());
      disconnectSettled = true;
      return { payload: {}, raw: '{}' };
    });

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$disconnect', lambda: 'DisconnectFn' },
    ]);
    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const attached = attachWebSocketServer({
      httpServer: server,
      apis: [{ api, apiPath: '/prod' }],
      pool,
      rieTimeoutMs: 60_000,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const warnSpy = vi.spyOn(ConsoleLogger.prototype, 'warn');
    try {
      const ws = await openWebSocket(port, '/prod');
      await waitFor(() => attached.registry.size() === 1, 1000);
      // Call `attached.close()` in the same tick as `ws.close()`, so its `wss.clients` snapshot
      // still holds the socket.
      ws.close();
      const t0 = Date.now();
      await attached.close();
      const elapsed = Date.now() - t0;
      // The lower bound also rejects a vacuous pass: with no `$disconnect` registered, `close()`
      // skips the drain and returns at once.
      expect(elapsed).toBeGreaterThanOrEqual(4_500);
      // Don't replace with an elapsed upper bound: a host stall makes it fail with no defect.
      expect(
        disconnectSettled,
        'the in-flight $disconnect settled before close() returned'
      ).toBe(false);
      const drainWarns = warnSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('graceful shutdown drained for')
      );
      expect(drainWarns).toHaveLength(1);
      expect(drainWarns[0]![0]).toContain('drained for 5000ms');
      expect(drainWarns[0]![0]).toContain('1/1 $disconnect handlers');
      expect(drainWarns[0]![0]).toContain('still in flight');
    } finally {
      warnSpy.mockRestore();
      rieModule.invokeRie.mockReset();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  }, CASE_TIMEOUT_MS);

  // In `websocket-server.ts`, `Promise.allSettled` runs only in the drain, after the count
  // snapshot, so a release triggered by it cannot land early.
  const gatedDisconnect = (): { opened: Promise<void>; release: () => void } => {
    let release!: () => void;
    const opened = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { opened, release };
  };

  const watchDrainStart = (): {
    started: Promise<unknown[]>;
    restore: () => void;
    calls: () => number;
  } => {
    const real = Promise.allSettled.bind(Promise);
    let seen = 0;
    let resolveStarted!: (items: unknown[]) => void;
    const started = new Promise<unknown[]>((resolve) => {
      resolveStarted = resolve;
    });
    const spy = vi
      .spyOn(Promise, 'allSettled')
      .mockImplementation(((items: Iterable<unknown>) => {
        const arr = Array.from(items);
        seen += 1;
        resolveStarted(arr);
        return real(arr as never);
      }) as typeof Promise.allSettled);
    return { started, restore: () => spy.mockRestore(), calls: () => seen };
  };

  /**
   * Counts fired `SHUTDOWN_DRAIN_MS` timers (socket-close 5s timers too): read it the moment
   * `close()` returns.
   */
  const watchCeilingFire = (): { fired: () => number; restore: () => void } => {
    const real = globalThis.setTimeout;
    let fired = 0;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      const wrapped =
        ms === 5_000
          ? (...args: unknown[]): void => {
              fired += 1;
              fn(...args);
            }
          : fn;
      return (real as unknown as (...a: unknown[]) => ReturnType<typeof setTimeout>)(
        wrapped,
        ms,
        ...rest
      );
    }) as unknown as typeof globalThis.setTimeout);
    return { fired: () => fired, restore: () => spy.mockRestore() };
  };

  it('returns through the drain COMPLETION arm when the $disconnect settles', async () => {
    rieModule.__resetQueue();
    const gate = gatedDisconnect();
    let disconnectSettled = false;
    rieModule.invokeRie.mockImplementation(async (_id: string, _meta: unknown, event: any) => {
      const routeKey = event?.requestContext?.routeKey;
      if (routeKey === '$connect') return { payload: { statusCode: 200 }, raw: '{}' };
      await gate.opened;
      disconnectSettled = true;
      return { payload: {}, raw: '{}' };
    });

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$disconnect', lambda: 'DisconnectFn' },
    ]);
    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const attached = attachWebSocketServer({
      httpServer: server,
      apis: [{ api, apiPath: '/prod' }],
      pool,
      rieTimeoutMs: 60_000,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const warnSpy = vi.spyOn(ConsoleLogger.prototype, 'warn');
    // Install these global patches inside `try`, just before `close()`: nothing else restores
    // them.
    let drain: ReturnType<typeof watchDrainStart> | undefined;
    let ceiling: ReturnType<typeof watchCeilingFire> | undefined;
    try {
      const ws = await openWebSocket(port, '/prod');
      await waitFor(() => attached.registry.size() === 1, 1000);
      ws.close();
      drain = watchDrainStart();
      ceiling = watchCeilingFire();
      const closing = attached.close();
      // Race against `close()`: if the drain is skipped, `drain.started` never settles and a bare
      // await only times out.
      const reached = await Promise.race([
        drain.started.then(() => 'drain' as const),
        closing.then(() => 'closed' as const),
      ]);
      expect(reached, 'close() returned without entering the drain').toBe('drain');
      gate.release();
      await closing;

      // Exactly 1 also proves no foreign `allSettled` call resolved `started` inside the spy
      // window.
      expect(drain.calls(), 'exactly one allSettled — the drain\'s').toBe(1);
      expect(disconnectSettled, 'the $disconnect ran to completion').toBe(true);
      expect(ceiling.fired(), 'close() returned before the drain ceiling fired').toBe(0);
      const drainWarns = warnSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('graceful shutdown drained for')
      );
      expect(drainWarns).toHaveLength(0);
    } finally {
      ceiling?.restore();
      drain?.restore();
      warnSpy.mockRestore();
      rieModule.invokeRie.mockReset();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  }, CASE_TIMEOUT_MS);

  it('names the leaked count and the snapshot SEPARATELY: 1 of 2 still in flight', async () => {
    rieModule.__resetQueue();
    const gates = [gatedDisconnect(), gatedDisconnect()];
    let dispatched = 0;
    rieModule.invokeRie.mockImplementation(async (_id: string, _meta: unknown, event: any) => {
      const routeKey = event?.requestContext?.routeKey;
      if (routeKey === '$connect') return { payload: { statusCode: 200 }, raw: '{}' };
      const gate = gates[dispatched] ?? gates[gates.length - 1]!;
      dispatched += 1;
      await gate.opened;
      return { payload: {}, raw: '{}' };
    });

    const pool = buildFakePool();
    const api = buildApi([
      { routeKey: '$connect', lambda: 'ConnectFn' },
      { routeKey: '$disconnect', lambda: 'DisconnectFn' },
    ]);
    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const attached = attachWebSocketServer({
      httpServer: server,
      apis: [{ api, apiPath: '/prod' }],
      pool,
      rieTimeoutMs: 60_000,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const warnSpy = vi.spyOn(ConsoleLogger.prototype, 'warn');
    let drain: ReturnType<typeof watchDrainStart> | undefined;
    let hungTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const first = await openWebSocket(port, '/prod');
      const second = await openWebSocket(port, '/prod');
      await waitFor(() => attached.registry.size() === 2, 1000);
      first.close();
      second.close();
      drain = watchDrainStart();
      const closing = attached.close();
      const reached = await Promise.race([
        drain.started.then((items) => ({ kind: 'drain' as const, items })),
        closing.then(() => ({ kind: 'closed' as const, items: [] as unknown[] })),
      ]);
      expect(reached.kind, 'close() returned without entering the drain').toBe('drain');
      expect(reached.items).toHaveLength(2);
      gates[0]!.release();
      const returned = await Promise.race([
        closing.then(() => 'closed' as const),
        new Promise<'hung'>((resolve) => {
          hungTimer = setTimeout(() => resolve('hung'), CEILING_REPORT_MS);
          hungTimer.unref?.();
        }),
      ]);
      expect(returned, 'close() never returned — the drain waited past its ceiling').toBe('closed');

      expect(drain.calls(), 'exactly one allSettled — the drain\'s').toBe(1);
      const drainWarns = warnSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('graceful shutdown drained for')
      );
      expect(drainWarns).toHaveLength(1);
      expect(drainWarns[0]![0]).toContain('1/2 $disconnect handlers');
    } finally {
      // Release the never-settling handler so it does not pend for the rest of the run.
      gates[1]!.release();
      if (hungTimer !== undefined) clearTimeout(hungTimer);
      drain?.restore();
      warnSpy.mockRestore();
      rieModule.invokeRie.mockReset();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  }, CASE_TIMEOUT_MS);
});
