/**
 * go-to-k/cdkd#7272: Lambda delivers an invocation's logs a few seconds after
 * the invoke returns, and creates the function's log group again when it is
 * gone. Measured: a log group deleted 1-3 s after an invoke came back ~3-5 s
 * later in 3 of 4 trials, and deleting the execution role first did not stop
 * it. A destroy deletes a custom resource (invoking its handler), the handler
 * and then the handler's log group within seconds of each other.
 *
 * `LambdaFunctionProvider.delete` notes the log group a deleted function
 * writes to; the log-group delete of that name, inside the window, watches for
 * it to come back. Process-wide, keyed by region and name. A LEAF.
 */

/** How long after a function's delete its late log delivery can still land. */
export const LATE_LOG_DELIVERY_WINDOW_MS = 15_000;

const deliveryWindowEnds = new Map<string, number>();
const key = (region: string, logGroupName: string): string => `${region}\0${logGroupName}`;

/** The log group a function writes to: `LoggingConfig.LogGroup`, else `/aws/lambda/<name>`. */
export function lambdaLogGroupName(
  functionName: string,
  properties: Record<string, unknown> | undefined
): string {
  const config = properties?.['LoggingConfig'];
  if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
    const group = (config as Record<string, unknown>)['LogGroup'];
    if (typeof group === 'string' && group !== '') return group;
  }
  return `/aws/lambda/${functionName}`;
}

/** Called once `DeleteFunction` succeeded. */
export function noteLambdaFunctionDeleted(
  region: string,
  logGroupName: string,
  now: number = Date.now()
): void {
  deliveryWindowEnds.set(key(region, logGroupName), now + LATE_LOG_DELIVERY_WINDOW_MS);
}

/** When the late delivery window for this log group ends, or `undefined` when none is open. */
export function lateLogDeliveryWindowEnd(
  region: string,
  logGroupName: string,
  now: number = Date.now()
): number | undefined {
  const end = deliveryWindowEnds.get(key(region, logGroupName));
  if (end === undefined) return undefined;
  if (end <= now) {
    deliveryWindowEnds.delete(key(region, logGroupName));
    return undefined;
  }
  return end;
}

/** Tests only. */
export function resetLateLogDeliveries(): void {
  deliveryWindowEnds.clear();
}
