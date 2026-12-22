/** Lambda delivers logs seconds after an invoke returns, recreating a deleted log group. */

export const LATE_LOG_DELIVERY_WINDOW_MS = 15_000;

const groupWindows = new Map<string, number>();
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

function anyOpen(windows: Map<string, number>, region: string, name: string, now: number): boolean {
  for (const [k, end] of windows) {
    const [, r, n] = JSON.parse(k) as [string, string, string];
    if (r === region && n === name && end > now) return true;
  }
  return false;
}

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

export function noteLambdaInvoked(functionArn: string, now: number = Date.now()): void {
  const fn = parseLambdaFunctionArn(functionArn);
  if (fn === undefined) return;
  const end = now + LATE_LOG_DELIVERY_WINDOW_MS;
  openWindow(invokedFunctions, key(fn.account, fn.region, fn.name), end);
  openWindow(groupWindows, key(fn.account, fn.region, defaultGroup(fn.name)), end);
}

export function wasInvoked(
  region: string,
  functionName: string,
  now: number = Date.now()
): boolean {
  return anyOpen(invokedFunctions, region, functionName, now);
}

/** A CDK cr.Provider framework invokes the user's handler, so the window carries to env-named ARNs. */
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

export function mayHaveWindow(
  region: string,
  logGroupName: string,
  now: number = Date.now()
): boolean {
  return anyOpen(groupWindows, region, logGroupName, now);
}

export function lateLogDeliveryWindowEnd(
  account: string,
  region: string,
  logGroupName: string,
  now: number = Date.now()
): number | undefined {
  return openEnd(groupWindows, key(account, region, logGroupName), now);
}

export function resetLateLogDeliveries(): void {
  groupWindows.clear();
  invokedFunctions.clear();
}
