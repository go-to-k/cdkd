/**
 * go-to-k/cdkd#7943: a NESTED member's removal must never make `update()`
 * send an empty string in its place. API Gateway refused the `''` replace a
 * dropped `AccessLogSetting` member sent ("Access Log value must not be
 * empty"), failing a deploy CloudFormation completes; an empty placeholder is
 * the reset no API documents, so a removal that needs a reset sends a real one
 * (a `remove` op, a default value) measured against CloudFormation, and one
 * CloudFormation keeps sends nothing.
 *
 * The harness's `update-remove` probe of every nested path (`probe`, in
 * `sdk-wire-harness.ts`) passes both sides' command inputs here; every
 * provider the wire cases cover is in scope, not only patch-op builders.
 * `NESTED_EMPTY_SENDS` lists a send measured to be right, with the issue
 * holding the measurement; only a measured row joins it.
 */

/** Resource type -> `<probe label> <empty send>` -> the issue measuring it. */
export const NESTED_EMPTY_SENDS: Readonly<Record<string, Readonly<Record<string, `#${number}`>>>> =
  {
    'AWS::S3::Bucket': {
      // Not a placeholder: `Filter: {Prefix: ''}` is S3's every-key scope, the
      // V2 form of a rule with no scope; S3 holds it and reads it back
      // (#1755), and the rule's member removal is #7683's
      // `LifecycleConfiguration.Rules.*` CloudFormation A/B.
      'LifecycleConfiguration.Rules.0.Prefix PutBucketLifecycleConfigurationCommand LifecycleConfiguration.Rules.*.Filter.Prefix':
        '#7683',
    },
  };

/** This file, as a failure message names it. */
export const NESTED_EMPTY_LEDGER_FILE = 'tests/unit/provisioning/sdk-wire-nested-empty.ts';

/** Whether `value` is a JSON Patch operation (`{op, path, value?}`). */
function isPatchOp(value: unknown): value is { op: string; path: string; value?: unknown } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v['op'] === 'string' && typeof v['path'] === 'string';
}

/**
 * Every empty string one recorded run's command inputs (`[command, input]`
 * JSON lines) carry, each as `<command> <where>`: a JSON Patch operation's
 * `op path`, otherwise the member path (list indices as `*`).
 */
export function emptySends(inputs: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (command: string, value: unknown, at: string): void => {
    if (value === '') {
      out.push(`${command} ${at}`);
      return;
    }
    if (isPatchOp(value)) {
      if (value.value === '') out.push(`${command} ${value.op} ${value.path}`);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(command, item, `${at}.*`);
      return;
    }
    for (const [key, member] of Object.entries(value)) {
      walk(command, member, at === '' ? key : `${at}.${key}`);
    }
  };
  for (const line of inputs) {
    const [command, input] = JSON.parse(line) as [string, unknown];
    walk(command, input, '');
  }
  return out;
}

/** A send's last location segment, lowercased (`replace /a/bC` -> `bc`). */
function sendLeaf(send: string): string {
  return (send.split(/[ ./]/).pop() ?? '').toLowerCase();
}

/**
 * The empty sends `removed` (update with `member` removed) carries beyond
 * `kept` (the same desired side with nothing removed), as a multiset, that
 * land on the removed member's own name (case-insensitive: `Format` and
 * `/accessLogSettings/format` alike). An empty value of ANOTHER member is a
 * default the call builds whole (S3's lifecycle `Filter.Prefix: ''`, which
 * matches every key), sent because the removal changed the call, not a
 * placeholder for what the template dropped. A member the SDK spells under
 * another name is out of reach here (`sdk-wire-member-renames.ts`).
 */
export function emptySendsOfRemoval(
  member: string,
  removed: readonly string[],
  kept: readonly string[]
): string[] {
  const left = new Map<string, number>();
  for (const s of emptySends(kept)) left.set(s, (left.get(s) ?? 0) + 1);
  const extra: string[] = [];
  for (const s of emptySends(removed)) {
    const n = left.get(s) ?? 0;
    if (n > 0) left.set(s, n - 1);
    else if (sendLeaf(s) === member.toLowerCase()) extra.push(s);
  }
  return extra;
}

/** The failure for empty sends of `resourceType` no row of the ledger lists. */
export function unrecordedNestedEmptyMessage(resourceType: string, sends: readonly string[]): string {
  return (
    `${resourceType}: removing a nested member makes update() send an empty string ` +
    `(${sends.join('; ')}). An API refuses or misreads an empty placeholder (go-to-k/cdkd#7943: ` +
    '"Access Log value must not be empty"): keep the member where CloudFormation keeps it, or ' +
    `send a real, measured reset; a send measured right goes in ${NESTED_EMPTY_LEDGER_FILE}.`
  );
}
