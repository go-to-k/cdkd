/**
 * API Gateway rate limits are per account and Region (10/s, burst 40; lower for some ops); SDK
 * retries cannot absorb throttling.
 */

const GLOBAL_BUCKET = { capacity: 30, perSecond: 8 };

const OPERATION_BUCKET = { capacity: 5, perSecond: 4 };
/** DeleteRestApi allows one request per 30 s per account. */
const DELETE_REST_API_BUCKET = { capacity: 1, perSecond: 1 / 30 };
/**
 * Per account: REST API create/import is 1 per 3 s (regional/private) or 30 s (edge, the default);
 * PutRestApi 1/s.
 */
const REGIONAL_CREATE_BUCKET = { capacity: 1, perSecond: 1 / 3 };
const EDGE_CREATE_BUCKET = { capacity: 1, perSecond: 1 / 30 };
const PUT_REST_API_BUCKET = { capacity: 1, perSecond: 1 };
const LIMITED_OPERATIONS: ReadonlyMap<string, { capacity: number; perSecond: number }> = new Map([
  ['CreateResource', OPERATION_BUCKET],
  ['DeleteResource', OPERATION_BUCKET],
  ['DeleteRestApi', DELETE_REST_API_BUCKET],
  ['CreateRestApi:REGIONAL', REGIONAL_CREATE_BUCKET],
  ['CreateRestApi:EDGE', EDGE_CREATE_BUCKET],
  ['ImportRestApi:REGIONAL', REGIONAL_CREATE_BUCKET],
  ['ImportRestApi:EDGE', EDGE_CREATE_BUCKET],
  ['PutRestApi', PUT_REST_API_BUCKET],
]);

export function pacingLane(operation: string, input: unknown): string {
  if (operation !== 'CreateRestApi' && operation !== 'ImportRestApi') return operation;
  const request = (input ?? {}) as {
    endpointConfiguration?: { types?: unknown };
    parameters?: Record<string, unknown>;
  };
  const declared =
    operation === 'CreateRestApi'
      ? Array.isArray(request.endpointConfiguration?.types)
        ? request.endpointConfiguration.types[0]
        : undefined
      : request.parameters?.['endpointConfigurationTypes'];
  const type = typeof declared === 'string' ? declared.toUpperCase() : '';
  return `${operation}:${type === 'REGIONAL' || type === 'PRIVATE' ? 'REGIONAL' : 'EDGE'}`;
}

export const API_GATEWAY_MAX_ATTEMPTS = 8;

class Bucket {
  protected tokens: number;
  protected last = 0;
  protected readonly capacity: number;
  protected readonly perMs: number;

  constructor(config: { capacity: number; perSecond: number }) {
    this.capacity = config.capacity;
    this.perMs = config.perSecond / 1000;
    this.tokens = config.capacity;
  }

  availableAt(now: number): number {
    const at = Math.max(now, this.last);
    const tokens = Math.min(this.capacity, this.tokens + (at - this.last) * this.perMs);
    return tokens >= 1 ? at : at + (1 - tokens) / this.perMs;
  }

  take(at: number): void {
    this.tokens = Math.min(this.capacity, this.tokens + (at - this.last) * this.perMs) - 1;
    this.last = at;
  }
}

/** The shared token is never booked ahead, so a call queued on its own bucket holds none of it. */
export class ApiGatewayPacer {
  private readonly all = new Bucket(GLOBAL_BUCKET);
  private readonly perOperation = new Map<string, Bucket>();

  reserveOperation(operation: string, now: number = performance.now()): number {
    const config = LIMITED_OPERATIONS.get(operation);
    if (config === undefined) return 0;
    let lane = this.perOperation.get(operation);
    if (lane === undefined) {
      lane = new Bucket(config);
      this.perOperation.set(operation, lane);
    }
    const start = lane.availableAt(now);
    lane.take(start);
    return Math.max(0, Math.ceil(start - now - 1e-6));
  }

  takeShared(now: number = performance.now()): number {
    const start = this.all.availableAt(now);
    if (start > now) return Math.max(1, Math.ceil(start - now - 1e-6));
    this.all.take(now);
    return 0;
  }
}

const pacers = new Map<string, ApiGatewayPacer>();

export function apiGatewayPacerFor(region: string): ApiGatewayPacer {
  let pacer = pacers.get(region);
  if (pacer === undefined) {
    pacer = new ApiGatewayPacer();
    pacers.set(region, pacer);
  }
  return pacer;
}

export function resetApiGatewayPacersForTests(): void {
  pacers.clear();
}

interface MiddlewareStack {
  addRelativeTo(
    middleware: (
      next: (args: unknown) => Promise<unknown>,
      context: { commandName?: string }
    ) => (args: unknown) => Promise<unknown>,
    options: { name: string; relation: 'after'; toMiddleware: string }
  ): void;
}

/**
 * Must run after the SDK retry middleware so retries are paced; `add` would ignore `addRelativeTo`
 * ordering.
 */
export function withApiGatewayPacing<
  T extends {
    middlewareStack: unknown;
    config: { region(): Promise<string> };
  },
>(client: T): T {
  const stack = client.middlewareStack as MiddlewareStack | undefined;
  if (typeof stack?.addRelativeTo !== 'function') return client;
  stack.addRelativeTo(
    (next, context) => async (args) => {
      const region = await client.config.region();
      const operation = (context.commandName ?? '').replace(/Command$/, '');
      const pacer = apiGatewayPacerFor(region);
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const ownWait = pacer.reserveOperation(
        pacingLane(operation, (args as { input?: unknown } | undefined)?.input)
      );
      if (ownWait > 0) await sleep(ownWait);
      for (let wait = pacer.takeShared(); wait > 0; wait = pacer.takeShared()) await sleep(wait);
      return next(args);
    },
    {
      name: 'cdkdApiGatewayPacing',
      relation: 'after',
      toMiddleware: 'retryMiddleware',
    }
  );
  return client;
}
