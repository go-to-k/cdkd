import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const PROVIDERS = join(ROOT, 'src', 'provisioning');

const REASON_FIELD =
  /\$\{[^}]*\b[\w?.]*\.(?:StatusReason|StateReason|StateChangeReason|failureReason|FailureReason|FailureMessage|FailureDetails|LastUpdateStatusReason|StateTransitionReason|stateReason|updateStatusReason|statusReason|rolloutStateReason|Reason|reason|Details|StatusMessage|ErrorMessage|errorMessage)\b|\$\{[^}]*\b(?:LastError|StatusReason|StateChangeReason|Error|Operation|FailureDetails|errorInformation)\??\.(?:Message|message)\b/;
const FAILURE_DETAIL = /\$\{[^}]*\.detail\b/;

const CDKD_OWN_REFUSAL =
  "the try wraps cdkd's own template-value refusal (requireConfigString / readDeclared*), no AWS call, so .detail is cdkd's text";
const CDKD_OWN_REASON = "a cdkd-built verdict's `reason`, not AWS text";
const EXEMPT: ReadonlyArray<{ file: string; expr: string; why: string }> = [
  { file: 'providers/cognito/update.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  {
    file: 'providers/dynamodb-table/update-preflight.ts',
    expr: 'describeAwsFailure(error).detail',
    why: CDKD_OWN_REFUSAL,
  },
  { file: 'providers/efs/mount-target.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  { file: 'providers/glue/database.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  {
    file: 'providers/iam-access-key-provider.ts',
    expr: 'describeAwsFailure(error).detail',
    why: CDKD_OWN_REFUSAL,
  },
  { file: 'providers/lambda-url-provider.ts', expr: 'describeAwsFailure(error).detail', why: CDKD_OWN_REFUSAL },
  {
    file: 'providers/route53/create-preflight.ts',
    expr: 'describeAwsFailure(error).detail',
    why: CDKD_OWN_REFUSAL,
  },
  {
    file: 'providers/custom-resource/create-update.ts',
    expr: 'cfnResponse.Reason',
    why: "the user's own handler's Reason, which CloudFormation shows the same way",
  },
  { file: 'providers/ec2/nat-gateway.ts', expr: 'zoneAddresses.reason', why: CDKD_OWN_REASON },
  { file: 'providers/ec2/nat-gateway.ts', expr: 'desired.reason', why: CDKD_OWN_REASON },
  { file: 'providers/sns-subscription-provider.ts', expr: 'planned.reason', why: CDKD_OWN_REASON },
  { file: 'providers/ec2-vpc-endpoint-provider.ts', expr: 'dns.reason', why: CDKD_OWN_REASON },
  {
    file: 'providers/acm-certificate/wait.ts',
    expr: '${failureReason}',
    why: "ACM's FailureReason is a closed enum (CAA_ERROR, ...), a machine code",
  },
  {
    file: 'providers/ecs/import.ts',
    expr: 'unanswered.reason',
    why: 'DescribeClusters failures[].reason is a short machine code (MISSING), displaySafe-rendered',
  },
];

const REASON_MEMBER =
  /\.(?:StatusReason|StateReason|StateChangeReason|failureReason|FailureReason|FailureMessage|FailureDetails|LastUpdateStatusReason|StateTransitionReason|stateReason|updateStatusReason|statusReason|rolloutStateReason|Reason|reason|Details|StatusMessage|ErrorMessage|errorMessage)\b/;

function reasonAliases(src: string): string[] {
  const out: string[] = [];
  const re = /\b(?:const|let)\s+(\w+)\s*=\s*([^;\n]*)/g;
  for (let m = re.exec(src); m !== null; m = re.exec(src)) {
    const rhs = m[2]!;
    if (/describeAws(?:StatusReason|Failure)\(/.test(rhs)) continue;
    if (REASON_MEMBER.test(rhs)) out.push(m[1]!);
  }
  return out;
}

function offendingInterpolations(rel: string, call: string, aliases: string[] = []): string[] {
  const exprs = EXEMPT.filter((e) => e.file === rel).map((e) => e.expr);
  const aliased = (part: string): boolean =>
    aliases.some((a) => new RegExp(`\\$\\{\\s*${a}\\b(?!\\.(?:summary|redacted))`).test(part));
  return (call.match(/\$\{[^}]*\}?/g) ?? []).filter(
    (part) =>
      (REASON_FIELD.test(part) || FAILURE_DETAIL.test(part) || aliased(part)) &&
      !part.includes('maskCallerIdentity(') &&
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

function thrownCalls(raw: string): string[] {
  // Strip comments first: "throw" in prose would start a scan that reads on into code.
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

  it('reads the provisioning tree, every call shape it claims (floors)', () => {
    expect(files.length).toBeGreaterThan(300);
    const calls = files.flatMap((f) => thrownCalls(readFileSync(f, 'utf8')));
    expect(calls.length).toBeGreaterThan(1000);
    expect(calls.filter((c) => c.startsWith('(')).length).toBeGreaterThan(500);
    expect(calls.filter((c) => /^throw\s+\w+\(/.test(c)).length).toBeGreaterThan(20);
    const aliases = files.flatMap((f) => reasonAliases(readFileSync(f, 'utf8')));
    expect(aliases.length).toBeGreaterThan(0);
  });

  it('no thrown message interpolates a reason field or a describeAwsFailure detail', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(PROVIDERS, file);
      const src = readFileSync(file, 'utf8');
      const aliases = reasonAliases(src);
      for (const call of thrownCalls(src)) {
        for (const part of offendingInterpolations(rel, call, aliases)) {
          offenders.push(`${rel}: ${part}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('every exemption still matches a thrown call (no stale entries)', () => {
    for (const { file, expr } of EXEMPT) {
      const src = readFileSync(join(PROVIDERS, file), 'utf8');
      const aliases = reasonAliases(src);
      const refused = thrownCalls(src).flatMap((c) =>
        offendingInterpolations('(unexempted)', c, aliases)
      );
      expect(
        refused.some((part) => part.includes(expr) || expr.includes(part)),
        `${file}: ${expr}`
      ).toBe(true);
    }
  });

  it('the scan catches an interpolated reason (self-check)', () => {
    const sample =
      "throw new ProvisioningError(`x ${resp.Certificate?.FailureReason} y`, t, l, p);\n" +
      'throw new Error(`x ${describeAwsFailure(error).detail}`);\n' +
      'throw wrap(`x ${failure.detail}`);';
    const calls = thrownCalls(sample);
    expect(calls).toHaveLength(3);
    expect(REASON_FIELD.test(calls[0]!)).toBe(true);
    expect(FAILURE_DETAIL.test(calls[1]!)).toBe(true);
    expect(FAILURE_DETAIL.test(calls[2]!)).toBe(true);
    const aliasSample = 'const why = resp.Group?.StatusReason;\nthrow new Error(`x ${why}`);';
    expect(
      offendingInterpolations('x.ts', thrownCalls(aliasSample)[0]!, reasonAliases(aliasSample))
    ).toEqual(['${why}']);
  });
});
