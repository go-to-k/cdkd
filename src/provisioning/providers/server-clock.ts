/**
 * Judge CreationTime on AWS's clock: local clocks drift far more than the margin, while SigV4
 * tolerates 5 minutes.
 */

export interface ServerClockReading {
  readonly sentAtMs: number;
  readonly receivedAtMs: number;
  readonly serverDateMs: number | undefined;
}

/**
 * HTTP Date has one-second resolution and CreationTime is stamped inside the request, so a fresh
 * create can differ from Date by a few seconds.
 */
export const SERVER_CLOCK_MARGIN_MS = 5_000;

/**
 * For proving that a create made nothing: the send was stamped by an earlier run, whose clock today's
 * reading says nothing about.
 */
export const EARLIER_RUN_CLOCK_MARGIN_MS = 24 * 60 * 60_000;

export const CLOCK_FALLBACK_MARGIN_MS = 5 * 60_000;

const readings = new WeakMap<object, ServerClockReading>();

interface MiddlewareStackLike {
  add(
    middleware: (
      next: (args: unknown) => Promise<{ response?: unknown }>
    ) => (args: unknown) => Promise<{ response?: unknown }>,
    options: { step: 'deserialize'; priority: 'low'; name: string }
  ): void;
}

const dateHeaderOf = (response: unknown): number | undefined => {
  const headers = (response as { headers?: Record<string, unknown> } | undefined)?.headers;
  if (headers === undefined || headers === null || typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'date' && typeof value === 'string') {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
  }
  return undefined;
};

/**
 * Low-priority `deserialize` sits inside the deserializer, so error responses are seen too; the
 * last attempt wins.
 */
export function withServerClock<C extends { middlewareStack: unknown }>(command: C): C {
  (command.middlewareStack as MiddlewareStackLike).add(
    (next) => async (args) => {
      const sentAtMs = Date.now();
      const result = await next(args);
      readings.set(command, {
        sentAtMs,
        receivedAtMs: Date.now(),
        serverDateMs: dateHeaderOf(result.response),
      });
      return result;
    },
    { step: 'deserialize', priority: 'low', name: 'cdkdServerClockMiddleware' }
  );
  return command;
}

export function serverClockReading(command: object): ServerClockReading | undefined {
  return readings.get(command);
}

export function recordServerClockForTests(command: object, reading: ServerClockReading): void {
  readings.set(command, reading);
}

export function earliestOwnCreationTime(
  firstSentLocalMs: number,
  reading: ServerClockReading | undefined
): number {
  if (reading?.serverDateMs === undefined) {
    return firstSentLocalMs - CLOCK_FALLBACK_MARGIN_MS;
  }
  const skewMs = reading.serverDateMs - reading.receivedAtMs;
  return firstSentLocalMs + skewMs - SERVER_CLOCK_MARGIN_MS;
}
