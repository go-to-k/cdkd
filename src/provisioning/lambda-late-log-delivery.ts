/**
 * go-to-k/cdkd#7272: Lambda delivers an invocation's logs a few seconds after
 * the invoke returns, and creates the function's log group again when it is
 * gone. Measured: a log group deleted 1-3 s after an invoke came back ~3-5 s
 * later in 3 of 4 trials, and deleting the execution role first did not stop
 * it. A destroy invokes a custom resource's handler (its Delete) and deletes
 * the handler's log group seconds later.
 *
 * The window opens where cdkd INVOKES a function (`invokeLambda`), for
 * `/aws/lambda/<name>`, so a log group deleted before or after the function
 * is covered and a function nothing invoked opens none (no added wait). A
 * function writing to `LoggingConfig.LogGroup` instead carries the window to
 * that group when it is deleted, and one calling other functions (a CDK
 * `cr.Provider` framework) carries it to them. The log-group delete inside a window watches
 * for the group to come back. Process-wide, keyed by account, region and
 * name. A LEAF.
 */

/** How long after an invoke its late log delivery can still land. */
export const LATE_LOG_DELIVERY_WINDOW_MS = 15_000;

/** account, region, log group name -> window end. */
const groupWindows = new Map<string, number>();
/** account, region, function name -> the end of its invoke's window. */
const invokedFunctions = new Map<string, number>();

const key = (account: string, region: string, name: string): string =>
  JSON.stringify([account, region, name]);
const defaultGroup = (functionName: string): string => `/aws/lambda/${functionName}`;

function openWindow(windows: Map<string, number>, k: string, end: number): void {
  windows.set(k, Math.max(windows.get(k) ?? 0, end));
}

function openEnd(windows: Map<string, number>, k: string, now: number): number | undefined {
  const end = windows.get(k);
  if (end === undefined) return undefined;
  if (end <= now) {
    windows.delete(k);
    return undefined;
  }
  return end;
}

/** Any open window for a name in this region, whatever the account (a cheap pre-check). */
function anyOpen(windows: Map<string, number>, region: string, name: string, now: number): boolean {
  for (const [k, end] of windows) {
    const [, r, n] = JSON.parse(k) as [string, string, string];
    if (r === region && n === name && end > now) return true;
  }
  return false;
}

/**
 * `arn:aws:lambda:<region>:<account>:function:<name>[:<qualifier>]`, or
 * `undefined` for anything else (a bare name, an SNS topic).
 */
export function parseLambdaFunctionArn(
  arn: string
): { region: string; account: string; name: string } | undefined {
  const parts = arn.split(':');
  if (parts.length < 7 || parts[0] !== 'arn' || parts[2] !== 'lambda' || parts[5] !== 'function') {
    return undefined;
  }
  const [, , , region, account, , name] = parts;
  if (!region || !account || !name) return undefined;
  return { region, account, name };
}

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
  return defaultGroup(functionName);
}

/** Called where cdkd invokes a function by its ARN. */
export function noteLambdaInvoked(functionArn: string, now: number = Date.now()): void {
  const fn = parseLambdaFunctionArn(functionArn);
  if (fn === undefined) return;
  const end = now + LATE_LOG_DELIVERY_WINDOW_MS;
  openWindow(invokedFunctions, key(fn.account, fn.region, fn.name), end);
  openWindow(groupWindows, key(fn.account, fn.region, defaultGroup(fn.name)), end);
}

/** Whether cdkd invoked this function within the window, in any account (a cheap pre-check). */
export function wasInvoked(
  region: string,
  functionName: string,
  now: number = Date.now()
): boolean {
  return anyOpen(invokedFunctions, region, functionName, now);
}

/**
 * Called once a function cdkd invoked is gone. Its invoke's window moves to
 * its `LoggingConfig` group, and to every function its environment names by
 * ARN: a CDK `cr.Provider` framework function calls the user's handler
 * (`USER_ON_EVENT_FUNCTION_ARN`) inside the invoke cdkd made, so that
 * handler's logs are late the same way.
 */
export function noteLambdaFunctionDeleted(
  account: string,
  region: string,
  functionName: string,
  logGroupName: string,
  environment: Record<string, unknown> | undefined,
  now: number = Date.now()
): void {
  const end = openEnd(invokedFunctions, key(account, region, functionName), now);
  if (end === undefined) return;
  openWindow(groupWindows, key(account, region, logGroupName), end);
  for (const value of Object.values(environment ?? {})) {
    if (typeof value !== 'string') continue;
    const fn = parseLambdaFunctionArn(value);
    if (fn === undefined) continue;
    openWindow(invokedFunctions, key(fn.account, fn.region, fn.name), end);
    openWindow(groupWindows, key(fn.account, fn.region, defaultGroup(fn.name)), end);
  }
}

/** Whether a log-group delete needs its account resolved (a cheap pre-check). */
export function mayHaveWindow(
  region: string,
  logGroupName: string,
  now: number = Date.now()
): boolean {
  return anyOpen(groupWindows, region, logGroupName, now);
}

/** When the late delivery window for this log group ends, or `undefined` when none is open. */
export function lateLogDeliveryWindowEnd(
  account: string,
  region: string,
  logGroupName: string,
  now: number = Date.now()
): number | undefined {
  return openEnd(groupWindows, key(account, region, logGroupName), now);
}

/** Tests only. */
export function resetLateLogDeliveries(): void {
  groupWindows.clear();
  invokedFunctions.clear();
}
