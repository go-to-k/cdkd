export interface LambdaFunctionAddress {
  name: string;
  partition?: string;
  region?: string;
  account?: string;
}

export function parseLambdaFunctionAddress(value: string): LambdaFunctionAddress | undefined {
  const full = /^arn:([^:]+):lambda:([^:]+):(\d{12}):function:([^:]+)$/.exec(value);
  if (full) return { partition: full[1]!, region: full[2]!, account: full[3]!, name: full[4]! };
  const partial = /^(\d{12}):function:([^:]+)$/.exec(value);
  if (partial) return { account: partial[1]!, name: partial[2]! };
  if (/^[A-Za-z0-9_-]+$/.test(value)) return { name: value };
  return undefined;
}

/** A bare name against an ARN leaves account and region unconfirmed: check with AWS before acting. */
export function sameLambdaFunctionAddress(a: string, b: string): boolean {
  if (a === b) return true;
  const x = parseLambdaFunctionAddress(a);
  const y = parseLambdaFunctionAddress(b);
  if (x === undefined || y === undefined) return false;
  return (
    x.name === y.name &&
    (x.partition === undefined || y.partition === undefined || x.partition === y.partition) &&
    (x.region === undefined || y.region === undefined || x.region === y.region) &&
    (x.account === undefined || y.account === undefined || x.account === y.account)
  );
}

export function canonicalLambdaFunctionName(value: string): string {
  return parseLambdaFunctionAddress(value)?.name ?? value;
}

/**
 * For secret masking and in-process turns only: never address a function with it, since it drops
 * the qualifier.
 */
export function lambdaFunctionNameForMask(value: string): string {
  const qualified =
    /^(?:arn:[^:]+:lambda:[^:]+:\d{12}:function:|\d{12}:function:)?([A-Za-z0-9_-]+)(?::[^:]+)?$/.exec(
      value
    );
  return qualified?.[1] ?? canonicalLambdaFunctionName(value);
}
