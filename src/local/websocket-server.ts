import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

import { describeAwsFailure, safeStringify } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import type { ContainerPool } from './container-pool.js';
import { invokeRie } from './rie-client.js';
import {
  buildConnectEvent,
  buildDisconnectEvent,
  buildMessageEvent,
  type WebSocketHandshakeSnapshot,
  type WebSocketLambdaEvent,
} from './websocket-event.js';
import {
  ConnectionRegistry,
  handleConnectionsRequest,
  parseConnectionsPath,
  type ConnectionRegistryEntry,
} from './websocket-mgmt-api.js';
import type { DiscoveredWebSocketApi } from './websocket-route-discovery.js';
import { parseSelectionExpressionPath } from './websocket-route-discovery.js';
// Namespace import so tests can spy on `bufferToBody`.
import * as websocketBody from './websocket-body.js';

const DEFAULT_INVOKE_TIMEOUT_MS = 60_000;

export interface WebSocketApiConfig {
  api: DiscoveredWebSocketApi;
  apiPath: string;
}

export interface AttachedWebSocketServer {
  registry: ConnectionRegistry;
  close: () => Promise<void>;
  apiPaths: readonly string[];
}

export interface AttachOptions {
  httpServer: HttpServer;
  apis: readonly WebSocketApiConfig[];
  pool: ContainerPool;
  rieTimeoutMs?: number;
}

export function attachWebSocketServer(opts: AttachOptions): AttachedWebSocketServer {
  const logger = getLogger().child('start-api/ws');
  const rieTimeoutMs = opts.rieTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
  const registry = new ConnectionRegistry();
  const wss = new WebSocketServer({ noServer: true });

  const apisByPath = new Map<string, WebSocketApiConfig>();
  const apiPaths: string[] = [];
  for (const cfg of opts.apis) {
    apisByPath.set(cfg.apiPath, cfg);
    apiPaths.push(cfg.apiPath);
  }

  // AWS invokes WebSocket handlers serially per connection; chain each connection's dispatches.
  const dispatchChainsByConnection = new Map<string, Promise<void>>();
  const enqueueDispatch = (connectionId: string, work: () => Promise<void>): Promise<void> => {
    const prev = dispatchChainsByConnection.get(connectionId) ?? Promise.resolve();
    const next = prev.then(work);
    // Store `next` itself, not `next.finally(...)`, or the identity check never matches and the
    // entry leaks.
    dispatchChainsByConnection.set(connectionId, next);
    void next.finally(() => {
      if (dispatchChainsByConnection.get(connectionId) === next) {
        dispatchChainsByConnection.delete(connectionId);
      }
    });
    return next;
  };

  const inFlightDisconnects = new Set<Promise<void>>();

  const upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = req.url ?? '/';
    const pathOnly = url.split('?', 1)[0]!;
    const cfg = apisByPath.get(pathOnly);
    if (!cfg) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      void onConnect(ws, req, cfg).catch((err) => {
        logger.error(
          `WebSocket $connect dispatch failed: ${err instanceof Error ? (err.stack ?? err.message) : safeStringify(err)}`
        );
        try {
          ws.close(1011, 'internal error');
        } catch {
          /** socket may already be closed */
        }
      });
    });
  };
  opts.httpServer.on('upgrade', upgradeListener);

  const MAX_PRE_VERDICT_FRAMES = 100;

  const onConnect = async (
    ws: WebSocket,
    req: IncomingMessage,
    cfg: WebSocketApiConfig
  ): Promise<void> => {
    const connectionId = randomUUID();
    const connectedAt = Date.now();
    const handshakeSnapshot = buildHandshakeSnapshot(req);
    const connectEvent = buildConnectEvent({
      connectionId,
      connectedAt,
      stage: cfg.api.stage,
      snapshot: handshakeSnapshot,
    });

    // Store raw refs only, bounded: no allocation work for a client `$connect` has not admitted.
    const preVerdictFrames: Array<{ raw: Buffer | ArrayBuffer | Buffer[]; isBinary: boolean }> = [];
    let preVerdictOverflow = false;
    let preVerdictClosed = false;

    const preListener = (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void => {
      if (preVerdictClosed) return;
      if (preVerdictFrames.length >= MAX_PRE_VERDICT_FRAMES) {
        if (!preVerdictOverflow) {
          preVerdictOverflow = true;
          logger.warn(
            `WebSocket connection ${connectionId}: pre-verdict message buffer overflowed (>${MAX_PRE_VERDICT_FRAMES} frames). Excess frames dropped — client is sending faster than the $connect handler can resolve. (api=${cfg.api.declaredAt})`
          );
        }
        return;
      }
      preVerdictFrames.push({ raw, isBinary });
    };
    ws.on('message', preListener);

    // No `close` / `error` listeners during the await: a connection that never completed
    // `$connect` must not fire `$disconnect`.

    const connectRoute = cfg.api.routes.find((r) => r.routeKey === '$connect');
    if (connectRoute) {
      const allowed = await invokeRouteAndDecideAuth(
        connectRoute.targetLambdaLogicalId,
        connectEvent,
        opts.pool,
        rieTimeoutMs
      );
      if (!allowed) {
        preVerdictClosed = true;
        preVerdictFrames.length = 0;
        ws.off('message', preListener);
        try {
          ws.close(1008, 'Forbidden');
        } catch {
          /** ignore */
        }
        logger.debug(
          `WebSocket $connect denied for connection ${connectionId} on ${cfg.api.declaredAt}`
        );
        return;
      }
    }

    preVerdictClosed = true;
    ws.off('message', preListener);

    if (ws.readyState !== ws.OPEN) {
      preVerdictFrames.length = 0;
      logger.debug(
        `WebSocket connection ${connectionId} closed during $connect await (readyState=${ws.readyState}) — skipping registration`
      );
      return;
    }

    const entry: ConnectionRegistryEntry = {
      connectionId,
      socket: ws,
      connectedAt,
      apiLogicalId: cfg.api.apiLogicalId,
      stage: cfg.api.stage,
    };
    registry.register(entry);
    logger.debug(
      `WebSocket connected: ${connectionId} (${cfg.api.declaredAt}, stage=${cfg.api.stage})`
    );

    ws.on('message', (raw, isBinary) => {
      const { body, isBase64Encoded } = websocketBody.bufferToBody(raw, isBinary);
      logger.debug(
        `WebSocket message received for connection ${connectionId}: ${body.slice(0, 200)}`
      );
      void enqueueDispatch(connectionId, () =>
        dispatchMessage(connectionId, cfg, body, isBase64Encoded, handshakeSnapshot).catch(
          (err) => {
            logger.error(
              `WebSocket message dispatch failed (connection ${connectionId}): ${err instanceof Error ? (err.stack ?? err.message) : safeStringify(err)}`
            );
            try {
              ws.send(
                JSON.stringify({
                  message: 'Internal server error',
                  connectionId,
                  requestId: randomUUID(),
                })
              );
            } catch {
              /** socket may already be closed */
            }
          }
        )
      );
    });
    ws.on('close', (code, reason) => {
      const reasonText = reason.toString('utf-8');
      const disconnectPromise = enqueueDispatch(connectionId, () =>
        onDisconnect(connectionId, cfg, handshakeSnapshot, code, reasonText).catch((err) => {
          logger.warn(
            `WebSocket $disconnect dispatch failed (connection ${connectionId}): ${describeAwsFailure(err).detail}`
          );
        })
      );
      inFlightDisconnects.add(disconnectPromise);
      void disconnectPromise.finally(() => {
        inFlightDisconnects.delete(disconnectPromise);
      });
    });
    ws.on('error', (err) => {
      logger.debug(
        `WebSocket error for connection ${connectionId}: ${describeAwsFailure(err).detail}`
      );
    });

    // Enqueue buffered frames synchronously so they dispatch ahead of frames that arrive during
    // the drain.
    for (const frame of preVerdictFrames) {
      const { body, isBase64Encoded } = websocketBody.bufferToBody(frame.raw, frame.isBinary);
      void enqueueDispatch(connectionId, () =>
        dispatchMessage(connectionId, cfg, body, isBase64Encoded, handshakeSnapshot).catch(
          (err) => {
            logger.error(
              `WebSocket buffered-message dispatch failed (connection ${connectionId}): ${err instanceof Error ? (err.stack ?? err.message) : safeStringify(err)}`
            );
          }
        )
      );
    }
    preVerdictFrames.length = 0;
  };

  const dispatchMessage = async (
    connectionId: string,
    cfg: WebSocketApiConfig,
    body: string,
    isBase64Encoded: boolean,
    snapshot: WebSocketHandshakeSnapshot
  ): Promise<void> => {
    const entry = registry.get(connectionId);
    if (!entry) return;

    const routeKey = selectRouteKey(cfg.api, body);
    const route = cfg.api.routes.find((r) => r.routeKey === routeKey);
    if (!route) {
      try {
        entry.socket.send(
          JSON.stringify({
            message: 'Internal server error',
            connectionId,
            requestId: randomUUID(),
          })
        );
      } catch {
        /** socket may have closed mid-error */
      }
      return;
    }
    const event = buildMessageEvent({
      connectionId,
      connectedAt: entry.connectedAt,
      stage: entry.stage,
      snapshot,
      routeKey,
      body,
      isBase64Encoded,
    });
    await invokeRoute(route.targetLambdaLogicalId, event, opts.pool, rieTimeoutMs);
  };

  const onDisconnect = async (
    connectionId: string,
    cfg: WebSocketApiConfig,
    snapshot: WebSocketHandshakeSnapshot,
    code: number,
    reason: string
  ): Promise<void> => {
    const entry = registry.unregister(connectionId);
    if (!entry) return;
    logger.debug(
      `WebSocket disconnected: ${connectionId} (code=${code}, reason=${reason || '<none>'})`
    );
    const disconnectRoute = cfg.api.routes.find((r) => r.routeKey === '$disconnect');
    if (!disconnectRoute) return;
    const event = buildDisconnectEvent({
      connectionId,
      connectedAt: entry.connectedAt,
      stage: entry.stage,
      snapshot,
      disconnectStatusCode: code,
      disconnectReason: reason,
    });
    await invokeRoute(disconnectRoute.targetLambdaLogicalId, event, opts.pool, rieTimeoutMs);
  };

  const SHUTDOWN_DRAIN_MS = 5_000;

  let closed = false;
  return {
    registry,
    apiPaths,
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      opts.httpServer.off('upgrade', upgradeListener);
      const clients: WebSocket[] = Array.from(wss.clients);
      const closes = clients.map(
        (ws) =>
          new Promise<void>((resolve) => {
            const onClose = (): void => resolve();
            ws.once('close', onClose);
            try {
              ws.close(1001, 'going away');
            } catch {
              resolve();
            }
            setTimeout(() => {
              ws.off('close', onClose);
              resolve();
            }, 5_000).unref();
          })
      );
      await Promise.all(closes);
      if (inFlightDisconnects.size > 0) {
        const drainStartCount = inFlightDisconnects.size;
        const drainComplete = Promise.allSettled(Array.from(inFlightDisconnects));
        const drainResult = await Promise.race([
          drainComplete.then(() => 'complete' as const),
          new Promise<'timeout'>((resolve) =>
            setTimeout(() => resolve('timeout'), SHUTDOWN_DRAIN_MS).unref()
          ),
        ]);
        if (drainResult === 'timeout' && inFlightDisconnects.size > 0) {
          logger.warn(
            `WebSocket graceful shutdown drained for ${SHUTDOWN_DRAIN_MS}ms; ` +
              `${inFlightDisconnects.size}/${drainStartCount} $disconnect handlers still in flight — leaking past shutdown.`
          );
        }
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}

export async function handleManagementRequest(
  req: IncomingMessage,
  res: ServerResponse,
  registry: ConnectionRegistry
): Promise<boolean> {
  const url = req.url ?? '';
  if (parseConnectionsPath(url) === null) return false;
  await handleConnectionsRequest({ req, res, registry });
  return true;
}

function selectRouteKey(api: DiscoveredWebSocketApi, body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return '$default';
  }
  const tokens = parseSelectionExpressionPath(api.routeSelectionExpression);
  let cursor: unknown = parsed;
  for (const token of tokens) {
    if (cursor === null || typeof cursor !== 'object') return '$default';
    cursor = (cursor as Record<string, unknown>)[token];
    if (cursor === undefined) return '$default';
  }
  const candidate = String(cursor);
  if (api.routes.some((r) => r.routeKey === candidate)) return candidate;
  return '$default';
}

async function invokeRoute(
  lambdaLogicalId: string,
  event: WebSocketLambdaEvent,
  pool: ContainerPool,
  rieTimeoutMs: number
): Promise<void> {
  const handle = await pool.acquire(lambdaLogicalId);
  try {
    await invokeRie(handle.containerHost, handle.hostPort, event, rieTimeoutMs);
  } finally {
    pool.release(handle);
  }
}

async function invokeRouteAndDecideAuth(
  lambdaLogicalId: string,
  event: WebSocketLambdaEvent,
  pool: ContainerPool,
  rieTimeoutMs: number
): Promise<boolean> {
  let result;
  try {
    const handle = await pool.acquire(lambdaLogicalId);
    try {
      result = await invokeRie(handle.containerHost, handle.hostPort, event, rieTimeoutMs);
    } finally {
      pool.release(handle);
    }
  } catch {
    return false;
  }
  if (result.payload && typeof result.payload === 'object') {
    const obj = result.payload as Record<string, unknown>;
    if (typeof obj['errorMessage'] === 'string' && typeof obj['statusCode'] !== 'number') {
      return false;
    }
    const status = obj['statusCode'];
    if (typeof status === 'number') {
      return status >= 200 && status < 300;
    }
  }
  // No explicit statusCode admits: AWS accepts a `$connect` handler that returns null or
  // undefined.
  return true;
}

function buildHandshakeSnapshot(req: IncomingMessage): WebSocketHandshakeSnapshot {
  const headers: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? [...value] : [value];
  }
  const url = req.url ?? '/';
  const queryIdx = url.indexOf('?');
  const rawQueryString = queryIdx >= 0 ? url.slice(queryIdx + 1) : '';
  const { single, multi } = parseQueryString(rawQueryString);
  const userAgent =
    typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;
  const sourceIp = req.socket.remoteAddress;
  return {
    headers,
    rawQueryString,
    ...(Object.keys(single).length > 0 && { queryStringParameters: single }),
    ...(Object.keys(multi).length > 0 && { multiValueQueryStringParameters: multi }),
    ...(sourceIp !== undefined && { sourceIp }),
    ...(userAgent !== undefined && { userAgent }),
  };
}

function parseQueryString(qs: string): {
  single: Record<string, string>;
  multi: Record<string, string[]>;
} {
  const single: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  if (qs.length === 0) return { single, multi };
  for (const pair of qs.split('&')) {
    if (pair.length === 0) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
    const rawVal = eq >= 0 ? pair.slice(eq + 1) : '';
    const key = safeDecode(rawKey);
    const val = safeDecode(rawVal);
    if (key === null) continue;
    single[key] = val ?? '';
    (multi[key] ??= []).push(val ?? '');
  }
  return { single, multi };
}

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

export { bufferToBody } from './websocket-body.js';
