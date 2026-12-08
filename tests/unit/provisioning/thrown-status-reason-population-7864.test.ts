import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * go-to-k/cdkd#7864: AWS's status-reason text never goes into a thrown
 * provider message (#2319). It goes to `debug`, and the message carries
 * `describeAwsStatusReason(...).summary`: the machine code plus the
 * `--verbose` pointer. The same holds for `describeAwsFailure(...).detail`.
 *
 * The scan reads each `new ProvisioningError(` / `new Error(` call under
 * `src/provisioning/providers/**` through its closing parenthesis, and refuses
 * one that interpolates a reason field read off a response, or a `.detail`.
 */
const ROOT = join(__dirname, '..', '..', '..');
const PROVIDERS = join(ROOT, 'src', 'provisioning', 'providers');

const REASON_FIELD =
  /\$\{[^}]*\b[\w?.]*\.(?:StatusReason|StateReason|StateChangeReason|failureReason|FailureReason|FailureMessage|FailureDetails|LastUpdateStatusReason|StateTransitionReason|stateReason|updateStatusReason|statusReason|rolloutStateReason|Reason|reason|Details)\b/;
const FAILURE_DETAIL = /\$\{[^}]*describeAwsFailure\([^)]*\)\.detail/;

/**
 * Sites allowed to put AWS text in the message, each with its reason.
 * Keyed `<path relative to providers/>`.
 */
const CDKD_OWN_REFUSAL =
  "the try wraps cdkd's own template-value refusal (requireConfigString / readDeclared*), no AWS call, so .detail is cdkd's text";
const CDKD_OWN_REASON = "a cdkd-built verdict's `reason`, not AWS text";
/** `<file relative to providers/>`, the interpolated expression, and why. */
const EXEMPT: ReadonlyArray<{ file: string; expr: string; why: string }> = [
  { file: 'cognito/update.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  {
    file: 'dynamodb-table/update-preflight.ts',
    expr: 'describeAwsFailure(error).detail',
    why: CDKD_OWN_REFUSAL,
  },
  { file: 'efs/mount-target.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  { file: 'glue/database.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  {
    file: 'iam-access-key-provider.ts',
    expr: 'describeAwsFailure(error).detail',
    why: CDKD_OWN_REFUSAL,
  },
  { file: 'lambda-url-provider.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  {
    file: 'route53/create-preflight.ts',
    expr: 'describeAwsFailure(error).detail',
    why: CDKD_OWN_REFUSAL,
  },
  {
    file: 'custom-resource/create-update.ts',
    expr: 'cfnResponse.Reason',
    why: "the user's own handler's Reason, which CloudFormation shows the same way",
  },
  { file: 'ec2/nat-gateway.ts', expr: 'zoneAddresses.reason', why: CDKD_OWN_REASON },
  { file: 'ec2/nat-gateway.ts', expr: 'desired.reason', why: CDKD_OWN_REASON },
  { file: 'sns-subscription-provider.ts', expr: 'planned.reason', why: CDKD_OWN_REASON },
  { file: 'ec2-vpc-endpoint-provider.ts', expr: 'dns.reason', why: CDKD_OWN_REASON },
  {
    file: 'ecs/import.ts',
    expr: 'unanswered.reason',
    why: 'DescribeClusters failures[].reason is a short machine code (MISSING), displaySafe-rendered',
  },
];

/** The interpolations in `call` the scan refuses, minus the exempt ones in `rel`. */
function offendingInterpolations(rel: string, call: string): string[] {
  const exprs = EXEMPT.filter((e) => e.file === rel).map((e) => e.expr);
  return (call.match(/\$\{[^}]*\}?/g) ?? []).filter(
    (part) =>
      (REASON_FIELD.test(part) || FAILURE_DETAIL.test(part)) &&
      !exprs.some((expr) => part.includes(expr))
  );
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** The text of a call starting at `start` (its `(`), through the matching `)`. */
function callText(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return src.slice(open);
}

/** The text of a `throw` statement starting at `start`, through its `;`. */
function throwText(src: string, start: number): string {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ';' && depth <= 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

/**
 * Every `new ProvisioningError(` / `new Error(` call, and every `throw`
 * statement (which also reaches a message handed to a wrapping helper such
 * as `throw wrapRefreshError(...)`).
 */
function thrownCalls(raw: string): string[] {
  // Comments say "throw" in prose; a scan from there would read on into code.
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\s\/\/ .*$/gm, '');
  const calls: string[] = [];
  const re = /new (?:ProvisioningError|Error)\(/g;
  for (let m = re.exec(src); m !== null; m = re.exec(src)) {
    calls.push(callText(src, m.index + m[0].length - 1));
  }
  const thrown = /\bthrow\s+(?!new (?:ProvisioningError|Error)\()/g;
  for (let m = thrown.exec(src); m !== null; m = thrown.exec(src)) {
    calls.push(throwText(src, m.index));
  }
  return calls;
}

describe('thrown provider messages carry no AWS status-reason text (go-to-k/cdkd#7864, #2319)', () => {
  const files = walk(PROVIDERS);

  it('reads the provider tree (floor)', () => {
    expect(files.length).toBeGreaterThan(300);
    const calls = files.flatMap((f) => thrownCalls(readFileSync(f, 'utf8')));
    expect(calls.length).toBeGreaterThan(1000);
  });

  it('no thrown message interpolates a reason field or a describeAwsFailure detail', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(PROVIDERS, file);
      for (const call of thrownCalls(readFileSync(file, 'utf8'))) {
        for (const part of offendingInterpolations(rel, call)) offenders.push(`${rel}: ${part}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('every exemption still matches a thrown call (no stale entries)', () => {
    for (const { file, expr } of EXEMPT) {
      const calls = thrownCalls(readFileSync(join(PROVIDERS, file), 'utf8'));
      expect(
        calls.some((c) => c.includes(expr) && (REASON_FIELD.test(c) || FAILURE_DETAIL.test(c))),
        `${file}: ${expr}`
      ).toBe(true);
    }
  });

  it('the scan catches an interpolated reason (self-check)', () => {
    const sample =
      "throw new ProvisioningError(`x ${resp.Certificate?.FailureReason} y`, t, l, p);\n" +
      'throw new Error(`x ${describeAwsFailure(error).detail}`);';
    const calls = thrownCalls(sample);
    expect(calls).toHaveLength(2);
    expect(REASON_FIELD.test(calls[0]!)).toBe(true);
    expect(FAILURE_DETAIL.test(calls[1]!)).toBe(true);
  });
});
