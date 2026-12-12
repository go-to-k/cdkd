/**
 * go-to-k/cdkd#8094: `describeAwsStatusReason` answers a reason with a code
 * and no message UNREDACTED, with `failureCodeWithoutMessage`'s text in both
 * halves. A caller whose unredacted arm prints only its own head (the shape
 * `text.redacted ? `${head}. ${text.summary}` : head`) drops that code: two
 * did (`dynamodb-settle-waits.ts`, EMR `scaling-policy-wait.ts`).
 *
 * This fence finds every call in `src/` and splits it by whether the reason
 * it passes can carry a code (an object literal with a `code` key, or a
 * variable). A message-only call has no code to drop. Every code-carrying
 * call is listed below with how its code reaches the thrown or logged text,
 * reviewed by reading the site; a new one, or a message-only call that
 * starts passing a code, fails here until it is reviewed and added.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../../..');

/** File → how each of its code-carrying calls surfaces the code. */
const REVIEWED_CODE_CARRYING: Record<string, readonly string[]> = {
  'src/provisioning/providers/dynamodb-settle-waits.ts': [
    'settledFailure: unredacted summary appended after the head (#8094)',
  ],
  'src/provisioning/providers/ec2-vpc-endpoint-provider.ts': [
    'create wait: unredacted arm prints (LastError <Code>) (#7864)',
    'delete wait: unredacted arm prints (LastError <Code>) (#7864)',
  ],
  'src/provisioning/providers/ec2/nat-gateway.ts': [
    'unredacted arm prints (FailureCode <Code>) (#7864)',
  ],
  'src/provisioning/providers/emr-cluster/core.ts': ['unredacted arm builds from detail'],
  'src/provisioning/providers/emr-cluster/delete.ts': ['warn prints summary on both arms'],
  'src/provisioning/providers/emr-instance-fleet-config-provider.ts': [
    'unredacted arm builds from detail',
  ],
  'src/provisioning/providers/emr-instance-group-config-provider.ts': [
    'unredacted arm builds from detail',
  ],
  'src/provisioning/providers/emr-instance-group-config/scaling-policy-wait.ts': [
    'unredacted summary appended after the head (#8094)',
  ],
  'src/provisioning/providers/firehose/core.ts': ['unredacted arm prints (<Type>) (#7864)'],
  'src/provisioning/providers/firehose/encryption.ts': ['unredacted arm prints (<Type>) (#7864)'],
  'src/provisioning/providers/lambda-function/errors.ts': ['unredacted arm builds from detail'],
  'src/provisioning/providers/lambda-network-connector-provider.ts': [
    'unredacted arm builds from detail',
  ],
  'src/provisioning/providers/lambda-web-function-endpoint-provider.ts': [
    'unredacted arm builds from detail',
  ],
  'src/provisioning/providers/lambda-web-function-revision-provider.ts': [
    'unredacted arm builds from detail',
  ],
  'src/provisioning/providers/rds-dbproxy-targetgroup/settle-wait.ts': [
    'the code is the head itself: reads UNAVAILABLE (<reason>)',
  ],
  'src/provisioning/providers/s3-bucket/apply-core.ts': ['warn prints summary on both arms'],
  'src/provisioning/providers/servicediscovery/core.ts': ['unredacted arm builds from detail'],
};

/**
 * Callers whose head already interpolates the code, so the head-only arm
 * drops nothing: rds-dbproxy's `reads UNAVAILABLE (${reason})`.
 */
const HEAD_CARRIES_CODE = new Set(['src/provisioning/providers/rds-dbproxy-targetgroup/settle-wait.ts']);

/** `x.redacted ? <summary text> : head` -- the unredacted arm is the head alone. */
const HEAD_ONLY_TERNARY = /\.redacted \? `[^`]*\$\{\w+\.summary\}` : (?:head\b|`\$\{head\}`)/;
/** `if (!x.redacted) throw f(head);` -- the same, as an early throw. */
const HEAD_ONLY_THROW = /if \(!\w+\.redacted\) \{? ?throw \w+\((?:head|`\$\{head\}`)\);/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return walk(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** The text between the call's `(` and its matching `)`. */
function callArgs(source: string, open: number): string {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')' && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error('unbalanced call');
}

/** Whether the reason argument (the first one) can carry a code. */
function passesCode(args: string): boolean {
  const first = args.trimStart();
  if (!first.startsWith('{')) return true; // a variable: its type allows `code`
  let depth = 0;
  for (let i = 0; i < first.length; i++) {
    if (first[i] === '{') depth++;
    else if (first[i] === '}' && --depth === 0) return /\bcode\s*:/.test(first.slice(0, i));
  }
  throw new Error('unbalanced reason literal');
}

function codeCarryingCalls(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of walk(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file);
    if (rel === 'src/utils/aws-failure-text.ts') continue; // the definition
    const source = readFileSync(file, 'utf8');
    for (const m of source.matchAll(/\bdescribeAwsStatusReason\(/g)) {
      const open = m.index + m[0].length - 1;
      if (passesCode(callArgs(source, open))) counts[rel] = (counts[rel] ?? 0) + 1;
    }
  }
  return counts;
}

describe('describeAwsStatusReason callers that can pass a code (go-to-k/cdkd#8094)', () => {
  it('are exactly the reviewed ones', () => {
    const reviewed = Object.fromEntries(
      Object.entries(REVIEWED_CODE_CARRYING).map(([file, sites]) => [file, sites.length])
    );
    expect(codeCarryingCalls()).toEqual(reviewed);
  });

  it('no reviewed caller keeps the head-only unredacted arm', () => {
    for (const file of Object.keys(REVIEWED_CODE_CARRYING)) {
      if (HEAD_CARRIES_CODE.has(file)) continue;
      const source = readFileSync(join(ROOT, file), 'utf8').replace(/\s+/g, ' ');
      // `x.redacted ? `${head}. ${x.summary}` : head` and
      // `if (!x.redacted) throw f(head);` both discard the unredacted detail.
      expect(source, file).not.toMatch(HEAD_ONLY_TERNARY);
      expect(source, file).not.toMatch(HEAD_ONLY_THROW);
    }
  });

  it('the head-only patterns match the pre-#8094 shapes (the check is live)', () => {
    for (const shape of [
      'return new Error(opts.maskSecrets(text.redacted ? `${head}. ${text.summary}` : head));',
      'return new Error(text.redacted ? `${head}. ${text.summary}` : `${head}`);',
    ]) {
      expect(shape).toMatch(HEAD_ONLY_TERNARY);
    }
    for (const shape of [
      'if (!reason.redacted) throw scalingPolicyFailure(head);',
      'if (!reason.redacted) throw scalingPolicyFailure(`${head}`);',
      'if (!reason.redacted) { throw scalingPolicyFailure(head); }',
    ]) {
      expect(shape).toMatch(HEAD_ONLY_THROW);
    }
  });
});
