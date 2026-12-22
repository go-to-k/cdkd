/**
 * Child processes (CDK app, docker) must get the user's original env: an app reading the injected
 * AWS_REGION would be pinned to it.
 */

let injected: { value: string; original: string | undefined } | undefined;

export function injectAwsRegion(region: string): void {
  injected ??= { value: region, original: process.env['AWS_REGION'] };
  injected.value = region;
  process.env['AWS_REGION'] = region;
}

export function injectedAwsRegionValue(): string | undefined {
  return injected?.value;
}

export function withoutInjectedAwsRegion<T extends Record<string, string | undefined>>(env: T): T {
  if (injected === undefined || env['AWS_REGION'] !== injected.value) return env;
  const out: Record<string, string | undefined> = { ...env };
  if (injected.original === undefined) delete out['AWS_REGION'];
  else out['AWS_REGION'] = injected.original;
  return out as T;
}

export function injectedAwsRegionOverride(): { AWS_REGION: string | undefined } | undefined {
  if (injected === undefined || process.env['AWS_REGION'] !== injected.value) return undefined;
  return { AWS_REGION: injected.original };
}

export function resetInjectedAwsRegionForTests(): void {
  injected = undefined;
}
