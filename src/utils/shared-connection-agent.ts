/**
 * Lets separate clients reuse one S3 / STS connection; a request signs itself, so no identity is
 * tied to a connection. Loaded by plain node: keep imports builtin-only.
 */

import type { ClientRequest } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';

const AGENT_OPTIONS = { keepAlive: true, maxSockets: Infinity } as const;

type AddRequest = (req: ClientRequest, options: { host?: string | null }) => void;

/** Regional STS and general-purpose S3 hosts only: every other service keeps a pool per client. */
const SHARED_HOST =
  /^(?:sts|(?:.+\.)?s3)\.(?:dualstack\.)?[a-z]{2,}(?:-[a-z]+)+-\d+\.amazonaws\.com(?:\.cn)?$/;

export function sharesConnections(host: string | null | undefined): boolean {
  return typeof host === 'string' && SHARED_HOST.test(host);
}

/** Under S3's own idle close (~5 s), so a write is not sent on a connection already dropped. */
export const SHARED_IDLE_MS = 4_000;

/** Agent `timeout` closes idle sockets only; a request in flight is never cut by it. */
const newPool = (): HttpsAgent => new HttpsAgent({ ...AGENT_OPTIONS, timeout: SHARED_IDLE_MS });

let pool = newPool();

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
    addRequestOf(pool)(req, options);
  }

  /** Aborts this client's own requests only, as destroying an unshared agent does. */
  override destroy(): void {
    for (const req of this.inFlight) req.destroy();
    this.inFlight.clear();
    super.destroy();
  }
}

export function resetSharedConnections(): void {
  pool.destroy();
  pool = newPool();
}
