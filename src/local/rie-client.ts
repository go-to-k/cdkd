import { setTimeout as delay } from 'node:timers/promises';
import { formatAuthority } from '../utils/url-authority.js';

const INVOKE_PATH = '/2015-03-31/functions/function/invocations';

/**
 * The RIE never answers 404/405 on INVOKE_PATH, so those mean another server on :8080. Other
 * statuses may be echoed by the runtime.
 */
const NOT_AN_RIE_STATUS: ReadonlySet<number> = new Set([404, 405]);

export interface InvokeResult {
  payload: unknown;
  raw: string;
}

/** Probe with HTTP, not TCP: Docker's port forwarder accepts connections before RIE is listening. */
export async function waitForRieReady(host: string, port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const ok = await httpProbe(host, port, 500);
      if (ok) {
        // Settle delay: the next fetch can still race RIE on cold Docker even after a successful
        // probe.
        await delay(250);
        return;
      }
    } catch (err) {
      lastError = err;
    }
    await delay(100);
  }

  const tail = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(
    // Raw host, not formatAuthority, which drops a zone id.
    `RIE did not become ready on ${host} port ${port} within ${timeoutMs}ms${tail}. ` +
      `The container may have exited early — check 'docker logs' output.`
  );
}

async function httpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://${formatAuthority(host, port)}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: controller.signal,
    });
    await response.text().catch(() => undefined);
    return true;
  } catch (err) {
    if (isTransientNetworkError(err)) return false;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return true;
  if (err.name === 'TypeError' && err.message === 'fetch failed') return true;
  const cause = (err as { cause?: { code?: string } }).cause;
  if (cause?.code === 'ECONNRESET') return true;
  if (cause?.code === 'ECONNREFUSED') return true;
  if (cause?.code === 'UND_ERR_SOCKET') return true;
  return false;
}

export async function invokeRie(
  host: string,
  port: number,
  event: unknown,
  timeoutMs: number
): Promise<InvokeResult> {
  const url = `http://${formatAuthority(host, port)}${INVOKE_PATH}`;
  const body = JSON.stringify(event ?? {});

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchWithStartupRetry(url, body, controller.signal);
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') {
      throw new Error(
        `RIE invoke at ${url} timed out after ${timeoutMs}ms. The handler may be hung; check container logs.`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const raw = await response.text();
  if (NOT_AN_RIE_STATUS.has(response.status)) {
    throw new Error(
      `The container answered the invoke at ${url} with HTTP ${response.status}, which the Lambda ` +
        'Runtime Interface Emulator never sends for that path: something else is listening on the ' +
        "container's port 8080 (the function's own server?). Check the container logs."
    );
  }
  let payload: unknown = raw;
  try {
    payload = JSON.parse(raw);
  } catch {
    // Non-JSON body — surface it as-is.
  }
  return { payload, raw };
}

async function fetchWithStartupRetry(
  url: string,
  body: string,
  signal: AbortSignal
): Promise<Response> {
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal,
      });
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'AbortError') throw err;
      lastError = err;
      if (attempt === maxAttempts) break;
      await delay(200);
    }
  }
  throw lastError;
}
