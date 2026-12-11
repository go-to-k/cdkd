/**
 * Measure, for every type of the registry snapshot that lists top-level
 * `required` properties, which of them CloudFormation refuses to see missing
 * (go-to-k/cdkd#8082), and write the result to
 * `tests/fixtures/cfn-top-level-required-measured.json`.
 *
 * Method (#7571's, run over the whole population): a CREATE change set of a
 * template declaring the type with `Properties: {}`. Early validation names
 * each missing required property in a `VALIDATION_ERROR` event
 * (`PROPERTY_VALIDATION`, `Required property [X] not found`) and the change
 * set FAILS; a type early validation does not check produces no event. The
 * change set is never executed, so nothing is created: the only AWS object is
 * one stack shell per worker in `REVIEW_IN_PROGRESS`, deleted at the end.
 *
 * Each type is measured ALONE, never batched: measured 2026-12-11, a template
 * holding several types reports at most 50 validation errors, and one type
 * whose early validation is not run (e.g. among AWS::APS::Scraper ..
 * AWS::AccessAnalyzer::Analyzer) turns the whole template's validation off,
 * so the change set of a 100-type batch was CREATE_COMPLETE with no event
 * even for `AWS::Lambda::Url`, which refuses alone.
 *
 * A type the region's CloudFormation does not recognise is refused at
 * CreateChangeSet ("Unrecognized resource types: [...]") and recorded as
 * `unrecognized`.
 *
 * Usage (network + AWS credentials, us-east-1, NOT part of gen:all-matrices):
 *   AWS_REGION=us-east-1 node --experimental-strip-types scripts/measure-top-level-required.ts
 * Then `vp run gen:top-level-required`.
 */
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DeleteChangeSetCommand,
  DeleteStackCommand,
  DescribeChangeSetCommand,
  DescribeEventsCommand,
  type OperationEvent,
} from '@aws-sdk/client-cloudformation';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-top-level-required.json');
export const MEASURED_PATH = resolve(repoRoot, 'tests/fixtures/cfn-top-level-required-measured.json');
const REGION = 'us-east-1';
/** Parallel workers, each with its own stack shell. */
const WORKERS = 6;
const REQUIRED_MESSAGE = /^Required property \[([A-Za-z0-9_]+)\] not found$/;

/** One type's measured outcome. */
export type TopLevelRequiredMeasurement =
  | {
      /** The schema's list when measured; a refresh that changes it needs a re-measurement. */
      readonly required: readonly string[];
      /** The properties CloudFormation named as missing, sorted. */
      readonly refused: readonly string[];
      /** Any other early-validation message for the resource (none expected). */
      readonly other?: readonly string[];
    }
  | { readonly required: readonly string[]; readonly unrecognized: true };

export interface TopLevelRequiredMeasurements {
  readonly _comment: readonly string[];
  readonly region: string;
  readonly measuredOn: string;
  readonly evidence: string;
  readonly types: Readonly<Record<string, TopLevelRequiredMeasurement>>;
}

/** Fold one change set's VALIDATION_ERROR events into per-logical-id refusals. */
export function foldEvents(
  events: readonly OperationEvent[]
): Map<string, { refused: Set<string>; other: Set<string> }> {
  const out = new Map<string, { refused: Set<string>; other: Set<string> }>();
  for (const e of events) {
    if (e.EventType !== 'VALIDATION_ERROR' || e.LogicalResourceId === undefined) continue;
    const entry = out.get(e.LogicalResourceId) ?? { refused: new Set(), other: new Set() };
    out.set(e.LogicalResourceId, entry);
    const match = REQUIRED_MESSAGE.exec(e.ValidationStatusReason ?? '');
    if (e.ValidationName === 'PROPERTY_VALIDATION' && match) entry.refused.add(match[1]!);
    else entry.other.add(`${e.ValidationName ?? '?'}: ${e.ValidationStatusReason ?? ''}`);
  }
  return out;
}

/** One measurement file per line per type, so a re-measurement diffs per type. */
export function serializeMeasurements(m: TopLevelRequiredMeasurements): string {
  const lines = [
    '{',
    `  "_comment": ${JSON.stringify(m._comment)},`,
    `  "region": ${JSON.stringify(m.region)},`,
    `  "measuredOn": ${JSON.stringify(m.measuredOn)},`,
    `  "evidence": ${JSON.stringify(m.evidence)},`,
    '  "types": {',
  ];
  const entries = Object.entries(m.types).sort(([a], [b]) => a.localeCompare(b));
  entries.forEach(([type, row], i) => {
    lines.push(`    ${JSON.stringify(type)}: ${JSON.stringify(row)}${i < entries.length - 1 ? ',' : ''}`);
  });
  lines.push('  }', '}', '');
  return lines.join('\n');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function measureBatch(
  cfn: CloudFormationClient,
  stackName: string,
  name: string,
  types: readonly string[]
): Promise<{ unrecognized: string[] } | { byType: Map<string, { refused: Set<string>; other: Set<string> }> }> {
  const resources: Record<string, unknown> = {};
  types.forEach((type, i) => {
    resources[`R${i}`] = { Type: type, Properties: {} };
  });
  try {
    await cfn.send(
      new CreateChangeSetCommand({
        StackName: stackName,
        ChangeSetName: name,
        ChangeSetType: 'CREATE',
        // IAM types refuse the change set without these, before validation runs.
        Capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'],
        TemplateBody: JSON.stringify({ Resources: resources }),
      })
    );
  } catch (err) {
    const message = (err as Error).message;
    const unrecognized = /Unrecognized resource types: \[([^\]]*)\]/.exec(message);
    if (unrecognized) return { unrecognized: unrecognized[1]!.split(',').map((t) => t.trim()) };
    throw err;
  }
  let status: string | undefined;
  let reason = '';
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const d = await cfn.send(new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: name }));
    status = d.Status;
    reason = d.StatusReason ?? '';
    if (status === 'FAILED' || status === 'CREATE_COMPLETE') break;
    if (status !== 'CREATE_PENDING' && status !== 'CREATE_IN_PROGRESS') {
      throw new Error(`change set ${name} reached ${status ?? 'no status'}: ${reason}`);
    }
    if (Date.now() > deadline) throw new Error(`change set ${name} still ${status} after 5 minutes`);
    await sleep(3000);
  }
  const events: OperationEvent[] = [];
  if (status === 'FAILED') {
    let token: string | undefined;
    do {
      const page = await cfn.send(
        new DescribeEventsCommand({ StackName: stackName, ChangeSetName: name, NextToken: token })
      );
      events.push(...(page.OperationEvents ?? []));
      token = page.NextToken;
    } while (token);
    if (!events.some((e) => e.EventType === 'VALIDATION_ERROR')) {
      const unrecognized = /Unrecognized resource types: \[([^\]]*)\]/.exec(reason);
      await cfn.send(new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: name }));
      if (unrecognized) return { unrecognized: unrecognized[1]!.split(',').map((t) => t.trim()) };
      throw new Error(`change set ${name} FAILED with no validation event: ${reason}`);
    }
  }
  await cfn.send(new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: name }));
  const byLogicalId = foldEvents(events);
  const byType = new Map<string, { refused: Set<string>; other: Set<string> }>();
  types.forEach((type, i) => {
    byType.set(type, byLogicalId.get(`R${i}`) ?? { refused: new Set(), other: new Set() });
  });
  return { byType };
}

async function main(): Promise<void> {
  const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as {
    types: Record<string, string[][]>;
  };
  const population = Object.entries(snapshot.types)
    .filter(([, paths]) => paths.length > 0)
    .map(([type, paths]) => [type, paths.map((p) => p[0]!).sort()] as const);
  const requiredOf = new Map(population);
  const cfn = new CloudFormationClient({ region: REGION, maxAttempts: 12 });
  const tag = process.env['MEASURE_TAG'] ?? String(Date.now());
  const types: Record<string, TopLevelRequiredMeasurement> = {};
  const queue = population.map(([type]) => type);
  let done = 0;
  const worker = async (w: number): Promise<void> => {
    const stackName = `cdkd-measure-required-${tag}-w${w}`;
    let n = 0;
    try {
      for (let type = queue.shift(); type !== undefined; type = queue.shift()) {
        const result = await measureBatch(cfn, stackName, `m${n++}`, [type]);
        if ('unrecognized' in result) {
          if (!result.unrecognized.includes(type)) {
            throw new Error(`${type}: unrecognized names ${result.unrecognized.join(', ')}`);
          }
          types[type] = { required: requiredOf.get(type)!, unrecognized: true };
        } else {
          const { refused, other } = result.byType.get(type)!;
          types[type] = {
            required: requiredOf.get(type)!,
            refused: [...refused].sort(),
            ...(other.size > 0 ? { other: [...other].sort() } : {}),
          };
        }
        if (++done % 100 === 0) process.stderr.write(`measured ${done}/${population.length}\n`);
      }
    } catch (err) {
      queue.length = 0; // stop the other workers after their current type
      throw err;
    } finally {
      await cfn.send(new DeleteStackCommand({ StackName: stackName })).catch((err: unknown) => {
        process.stderr.write(`DELETE ${stackName} by hand: ${(err as Error).message}\n`);
      });
    }
  };
  // allSettled, so every worker's `finally` deletes its stack shell before a
  // failure ends the run.
  const settled = await Promise.allSettled(Array.from({ length: WORKERS }, (_, w) => worker(w)));
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  if (Object.keys(types).length !== population.length) {
    throw new Error(`measured ${Object.keys(types).length} of ${population.length} types`);
  }
  const out: TopLevelRequiredMeasurements = {
    _comment: [
      'Per type of tests/fixtures/cfn-registry-top-level-required.json with a required list: the',
      'properties a CREATE change set of `Properties: {}` named as `Required property [X] not',
      'found` (early validation; nothing executed). Written by scripts/measure-top-level-required.ts',
      '(go-to-k/cdkd#8082); read by scripts/gen-top-level-required.ts.',
    ],
    region: REGION,
    measuredOn: new Date().toISOString().slice(0, 10),
    evidence: '#8082',
    types,
  };
  const tmp = `${MEASURED_PATH}.tmp`;
  writeFileSync(tmp, serializeMeasurements(out));
  renameSync(tmp, MEASURED_PATH);
  process.stderr.write(`wrote ${Object.keys(types).length} types to ${MEASURED_PATH}\n`);
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`measure-top-level-required: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
