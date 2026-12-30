import { resolvedResourceTimeoutMs, sdkWaitCapMs } from '../../resource-timeout-registry.js';

export interface ResponseWait {
  readonly timeoutMs: number;
  /** It ends early, to fit the enclosing deadline. */
  readonly cutShort: boolean;
}

/** Seconds, 1 to 3600; a template number arrives as text. */
function serviceTimeoutMs(properties: unknown): number | undefined {
  const value = (properties as { ServiceTimeout?: unknown } | null | undefined)?.ServiceTimeout;
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '') return undefined;
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600 ? seconds * 1000 : undefined;
}

/** The wait for a handler that can answer after its invocation returned. */
export function responseWait(
  resourceType: string | undefined,
  properties: unknown,
  limitMs: number
): ResponseWait {
  const capMs = resourceType === undefined ? limitMs : sdkWaitCapMs(resourceType, limitMs);
  const asked = serviceTimeoutMs(properties);
  if (asked !== undefined) return { timeoutMs: Math.min(asked, capMs), cutShort: capMs < asked };
  const explicitMs =
    resourceType === undefined ? 0 : (resolvedResourceTimeoutMs(resourceType) ?? 0);
  return { timeoutMs: capMs, cutShort: capMs < Math.max(limitMs, explicitMs) };
}
