/**
 * Lets separate clients reuse one S3 / STS connection; a request signs itself, so no identity is
 * tied to a connection. Loaded by plain node: keep imports builtin-only.
 */

import type { ClientRequest } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';

const AGENT_OPTIONS = { keepAlive: true, maxSockets: Infinity } as const;

type AddRequest = (req: ClientRequest, options: { host?: string | null }) => void;

/** Regional STS and general-purpose S3 hosts only: every other service keeps a pool per client. */
const SHARED_HOST =
  /^(?:sts|(?:.+\.)?s3)\.(?:dualstack\.)?[a-z]{2,}(?:-[a-z]+)+-\d+\.amazonaws\.com(?:\.cn)?$/;

export function sharesConnections(host: string | null | undefined): boolean {
  return typeof host === 'string' && SHARED_HOST.test(host);
}

/** A margin: S3 closed idle connections after 6.0 s when measured (2026-12-23), undocumented. */
export const SHARED_IDLE_MS = 4_000;

/** Agent `timeout` closes idle sockets only; a request in flight is never cut by it. */
const newPool = (): HttpsAgent => new HttpsAgent({ ...AGENT_OPTIONS, timeout: SHARED_IDLE_MS });

let pool = newPool();

/** When each connection's last request started: S3 may have answered long before we read it. */
const lastUsed = new WeakMap<Socket, number>();

/** The timer alone cannot do this: a blocked event loop holds it back, and the write goes first. */
function closeStaleConnections(): void {
  const oldest = performance.now() - SHARED_IDLE_MS;
  for (const socket of Object.values(pool.freeSockets).flatMap((free) => [...(free ?? [])])) {
    if ((lastUsed.get(socket) ?? 0) > oldest) continue;
    socket.destroy();
    // Leaves the pool now; `close` would come only after the caller picked it.
    socket.emit('agentRemove');
  }
}

function addRequestOf(agent: HttpsAgent): AddRequest {
  return (agent as unknown as { addRequest: AddRequest }).addRequest.bind(agent);
}

export class SharedConnectionAgent extends HttpsAgent {
  private readonly inFlight = new Set<ClientRequest>();

  private readonly shares: (host: string | null | undefined) => boolean;

  constructor(shares = sharesConnections) {
    super(AGENT_OPTIONS);
    this.shares = shares;
  }

  /** Node's agent entry point, absent from its type declarations. */
  addRequest(req: ClientRequest, options: { host?: string | null }): void {
    if (!this.shares(options.host)) {
      (HttpsAgent.prototype as unknown as { addRequest: AddRequest }).addRequest.call(
        this,
        req,
        options
      );
      return;
    }
    this.inFlight.add(req);
    req.once('close', () => this.inFlight.delete(req));
    const startedAt = performance.now();
    req.once('socket', (socket) => lastUsed.set(socket, startedAt));
    closeStaleConnections();
    addRequestOf(pool)(req, options);
  }

  /** Aborts this client's own requests only, as destroying an unshared agent does. */
  override destroy(): void {
    for (const req of this.inFlight) {
      // Already answered: its connection is on the way back to the pool.
      if (req.destroyed) continue;
      // The socket, not the request: `req.destroy()` drops an answer not read yet.
      if (req.socket) req.socket.destroy();
      else req.destroy();
    }
    this.inFlight.clear();
    super.destroy();
  }
}

export function resetSharedConnections(): void {
  pool.destroy();
  pool = newPool();
}
