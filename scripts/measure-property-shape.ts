/**
 * Measure, for every registry type whose schema fixes the JSON kind of a
 * property path, whether CloudFormation refuses the other kind there
 * (go-to-k/cdkd#8099), and write `tests/fixtures/cfn-property-shape-measured.json`.
 *
 * The property-shape pre-flight (`src/provisioning/property-shape.ts`, #4357)
 * assumed CloudFormation validates every schema-handled type's kinds. That
 * holds only where it validates the type early at all: #8082 measured 198
 * types whose CREATE change set named nothing, and e.g. `AWS::Lex::Bot`
 * accepts a change set with `BotLocales` as an object. So each type is
 * measured, and only a refusing type is gated beyond the 154 schema fixtures.
 *
 * Method (#8082's): one CREATE change set per type, never executed, declaring
 * the type with ONE property path of the opposite kind (`{}` where the schema
 * wants an array, `[]` where it wants an object): a top-level path when the
 * type has one, else its shortest. Refused when a failing validation event
 * at that path says `expected type: JSONArray` / `JSONObject` (the
 * per-property form or an item of the aggregated handler-schema form). The
 * type's verdict extends to every path of its table, as the nested
 * undeclared-member gate's per-type verdict does (#7944): both checks run
 * against the registry schema as a whole.
 *
 * Usage (network + AWS credentials, us-east-1, NOT part of gen:all-matrices):
 *   AWS_REGION=us-east-1 node --experimental-strip-types scripts/measure-property-shape.ts
 * `MEASURE_TYPES=<type>,<type>` measures only those and prints the rows.
 * Then `vp run gen:property-shape`.
 */
import { CloudFormationClient, DeleteStackCommand, type OperationEvent } from '@aws-sdk/client-cloudformation';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChangeSet, send, serializeMeasurements } from './measure-undeclared-and-nested-required.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-property-shapes.json');
export const PROPERTY_SHAPE_MEASURED_PATH = resolve(
  repoRoot,
  'tests/fixtures/cfn-property-shape-measured.json'
);
const REGION = 'us-east-1';
const WORKERS = 4;
const KIND_MESSAGE = /expected type: JSON(Array|Object), found: JSON(Array|Object)/;

type Kind = 'array' | 'object';

/** One type's measured outcome. */
export type PropertyShapeMeasurement =
  | { readonly path: string; readonly expected: Kind; readonly refused: boolean }
  | { readonly unrecognized: true };

/** The path probed for a type: a top-level one when it has one, else the shortest, then by name. */
export function probePath(shapes: Readonly<Record<string, string>>): [string, Kind] | undefined {
  const rows = Object.entries(shapes).filter(
    (row): row is [string, Kind] => row[1] === 'array' || row[1] === 'object'
  );
  const depth = (path: string): number => path.split(/\.|\[\]/).length;
  rows.sort(([a], [b]) => depth(a) - depth(b) || a.localeCompare(b));
  return rows[0];
}

/**
 * `Properties` holding the opposite kind at `path` (`.` a member, `[]` an
 * element), and nothing else but the enclosing objects and arrays.
 */
export function wrongKindProperties(path: string, expected: Kind): Record<string, unknown> {
  const steps: Array<{ key: string } | { item: true }> = [];
  for (const part of path.split('.')) {
    const name = part.replace(/(\[\])+$/, '');
    steps.push({ key: name });
    for (let i = 0; i < (part.length - name.length) / 2; i++) steps.push({ item: true });
  }
  const build = (i: number): unknown => {
    if (i === steps.length) return expected === 'array' ? {} : [];
    const step = steps[i]!;
    return 'item' in step ? [build(i + 1)] : { [step.key]: build(i + 1) };
  };
  return build(0) as Record<string, unknown>;
}

/** True when a failing event refuses the wrong kind at `path`. */
export function refusesKind(events: readonly OperationEvent[], path: string, expected: Kind): boolean {
  const want = path.replace(/\[\]/g, '');
  const kind = expected === 'array' ? 'Array' : 'Object';
  const at = (pointer: string): string =>
    pointer
      .split('/')
      .filter((s) => s !== '' && !/^\d+$/.test(s))
      .join('.');
  for (const e of events) {
    if (e.EventType !== 'VALIDATION_ERROR' || e.ValidationFailureMode === 'WARN') continue;
    const reason = e.ValidationStatusReason ?? '';
    const prefix = '/Resources/R/Properties';
    const pointer = e.ValidationPath ?? '';
    const own = KIND_MESSAGE.exec(reason);
    if (own && own[1] === kind && pointer.startsWith(prefix) && at(pointer.slice(prefix.length)) === want) {
      return true;
    }
    const aggregated = /^Resource failed early property validation due to: \[(.*)\]$/s.exec(reason);
    for (const item of aggregated?.[1]!.split(/, (?=#)/) ?? []) {
      const m = /^#([^:\s]*): (.*)$/.exec(item);
      const k = m && KIND_MESSAGE.exec(m[2]!);
      if (m && k && k[1] === kind && at(m[1]!) === want) return true;
    }
  }
  return false;
}

async function main(): Promise<void> {
  const snapshot = (JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as { types: Record<string, Record<string, string>> })
    .types;
  const only = process.env['MEASURE_TYPES']?.split(',').filter(Boolean);
  const queue = (only ?? Object.keys(snapshot)).flatMap((type) => {
    const probe = probePath(snapshot[type] ?? {});
    return probe ? [{ type, path: probe[0], expected: probe[1] }] : [];
  });
  const total = queue.length;
  const cfn = new CloudFormationClient({ region: REGION, maxAttempts: 12 });
  const tag = process.env['MEASURE_TAG'] ?? String(Date.now());
  const types: Record<string, PropertyShapeMeasurement> = {};
  let done = 0;
  const stop = (): void => {
    queue.length = 0; // workers finish their change set, then delete their shells
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const worker = async (w: number): Promise<void> => {
    const stackName = `cdkd-measure-shape-${tag}-w${w}`;
    let n = 0;
    try {
      for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
        const events = await runChangeSet(
          cfn,
          stackName,
          `s${n++}`,
          job.type,
          wrongKindProperties(job.path, job.expected)
        );
        types[job.type] =
          events === 'unrecognized'
            ? { unrecognized: true }
            : { path: job.path, expected: job.expected, refused: refusesKind(events, job.path, job.expected) };
        if (only) process.stdout.write(`${JSON.stringify({ type: job.type, ...types[job.type] })}\n`);
        if (++done % 100 === 0) process.stderr.write(`measured ${done}/${total}\n`);
      }
    } catch (err) {
      stop();
      throw err;
    } finally {
      await send(cfn, new DeleteStackCommand({ StackName: stackName })).catch((err: unknown) => {
        process.stderr.write(`DELETE ${stackName} by hand: ${(err as Error).message}\n`);
      });
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: WORKERS }, (_, w) => worker(w)));
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  if (only) return;
  if (Object.keys(types).length !== total) throw new Error(`measured ${Object.keys(types).length} of ${total} types`);
  const out = serializeMeasurements(
    {
      _comment: [
        'Per type of tests/fixtures/cfn-registry-property-shapes.json with a fixed-kind path: the path a',
        'CREATE change set (never executed) declared with the opposite JSON kind, and whether',
        'CloudFormation refused it (`expected type: JSONArray` / `JSONObject`). Written by',
        'scripts/measure-property-shape.ts (go-to-k/cdkd#8099); read by scripts/gen-property-shape.ts.',
      ],
      region: REGION,
      measuredOn: new Date().toISOString().slice(0, 10),
      evidence: '#8099',
    },
    types
  );
  const tmp = `${PROPERTY_SHAPE_MEASURED_PATH}.tmp`;
  writeFileSync(tmp, out);
  renameSync(tmp, PROPERTY_SHAPE_MEASURED_PATH);
  process.stderr.write(`wrote ${total} types\n`);
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`measure-property-shape: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
