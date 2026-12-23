/**
 * Writes tests/fixtures/api-create-only-candidates.json: per type, the top-level properties its
 * create call takes and its update call does not, read from the AWS API models (botocore's data
 * directory, the one argument). Neither the registry schema nor the service spec names these.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../tests/fixtures');
export const API_CREATE_ONLY_FIXTURE = join(fixtures, 'api-create-only-candidates.json');

/** Members of an operation's input: `top` at the top level, `deep` at any level read. */
export interface OperationInput {
  readonly top: ReadonlySet<string>;
  readonly deep: ReadonlySet<string>;
}
export type OperationInputs = ReadonlyMap<string, OperationInput>;
type Paths = Readonly<Record<string, readonly (readonly string[])[]>>;

export interface CandidateSources {
  readonly properties: Paths;
  readonly createOnly: Paths;
  readonly conditional: Paths;
  readonly readOnly: Paths;
  readonly createActions: Readonly<Record<string, readonly string[]>>;
  readonly updateActions: Readonly<Record<string, readonly string[]>>;
  readonly inputs: OperationInputs;
}

const CREATES = /:(create|put|register|start|run|allocate|request|import)/;
const READS = /:(get|list|describe|batchget|search|lookup|head|select|query|test|validate|passrole)/;

export function deriveApiCreateOnly(s: CandidateSources): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const known = (actions: readonly string[] | undefined): string[] =>
    (actions ?? []).map((a) => a.toLowerCase()).filter((a) => s.inputs.has(a));
  for (const type of Object.keys(s.properties).sort()) {
    const creates = known(s.createActions[type]).filter((a) => CREATES.test(a));
    // A create the update handler may also call is its replace or its child create, not an update.
    const updates = known(s.updateActions[type]).filter(
      (a) => !READS.test(a) && !(a.includes(':create') && creates.includes(a))
    );
    if (creates.length === 0 || updates.length === 0) continue;
    const updated = new Set(updates.flatMap((a) => [...s.inputs.get(a)!.deep]));
    const decided = new Set(
      [s.createOnly, s.conditional, s.readOnly].flatMap((paths) =>
        (paths[type] ?? []).filter((p) => p.length === 1).map((p) => p[0])
      )
    );
    const found = s.properties[type]!.map((p) => p[0]!).filter((name) => {
      const n = name.toLowerCase();
      return (
        !decided.has(name) &&
        !n.includes('tag') &&
        creates.some((a) => s.inputs.get(a)!.top.has(n)) &&
        !updated.has(n)
      );
    });
    if (found.length > 0) out[type] = found.sort();
  }
  return out;
}

interface Shape {
  type?: string;
  members?: Record<string, { shape: string }>;
  member?: { shape: string };
}
interface Model {
  metadata: { signingName?: string; endpointPrefix?: string };
  operations: Record<string, { input?: { shape: string } }>;
  shapes: Record<string, Shape>;
}

const DEPTH = 3;

export function readOperationInputs(dataDir: string): OperationInputs {
  const out = new Map<string, { top: Set<string>; deep: Set<string> }>();
  for (const service of readdirSync(dataDir, { withFileTypes: true })) {
    if (!service.isDirectory()) continue;
    const dir = join(dataDir, service.name);
    const version = readdirSync(dir).sort().at(-1);
    const file = ['service-2.json', 'service-2.json.gz']
      .map((f) => join(dir, version ?? '', f))
      .find((f) => existsSync(f));
    if (!file) continue;
    const raw = readFileSync(file);
    const model = JSON.parse((file.endsWith('.gz') ? gunzipSync(raw) : raw).toString()) as Model;
    const collect = (shape: string, depth: number, into: Set<string>): void => {
      const { members, member } = model.shapes[shape] ?? {};
      for (const [name, m] of Object.entries(members ?? {})) {
        into.add(name.toLowerCase());
        if (depth > 0) collect(m.shape, depth - 1, into);
      }
      if (member && depth > 0) collect(member.shape, depth - 1, into);
    };
    const prefixes = new Set(
      [service.name, model.metadata.signingName, model.metadata.endpointPrefix].filter((p) => p)
    );
    for (const [operation, { input }] of Object.entries(model.operations)) {
      if (!input) continue;
      for (const prefix of prefixes) {
        const key = `${prefix}:${operation}`.toLowerCase();
        const entry = out.get(key) ?? { top: new Set<string>(), deep: new Set<string>() };
        collect(input.shape, 0, entry.top);
        collect(input.shape, DEPTH, entry.deep);
        out.set(key, entry);
      }
    }
  }
  return out;
}

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(fixtures, `${name}.json`), 'utf8')) as Record<string, unknown>;

export function readCandidateSources(inputs: OperationInputs): CandidateSources {
  const paths = (name: string): Paths => fixture(name)['types'] as Paths;
  return {
    properties: paths('cfn-registry-top-level-properties'),
    createOnly: paths('cfn-registry-create-only-paths'),
    conditional: paths('cfn-registry-conditional-create-only-paths'),
    readOnly: paths('cfn-registry-read-only-paths'),
    createActions: fixture('cfn-create-handler-actions')['createActions'] as CandidateSources['createActions'],
    updateActions: fixture('cfn-update-handler-actions')['updateActions'] as CandidateSources['updateActions'],
    inputs,
  };
}

const MIN_OPERATIONS = 10_000;

function main(dataDir: string | undefined): void {
  if (!dataDir) throw new Error('usage: refresh-api-create-only-candidates.ts <botocore data directory>');
  const inputs = readOperationInputs(dataDir);
  if (inputs.size < MIN_OPERATIONS) throw new Error(`${dataDir}: only ${inputs.size} operations`);
  const types = deriveApiCreateOnly(readCandidateSources(inputs));
  const _comment = [
    'Top-level properties the create call of a type takes and its update call does not, which no',
    'registry schema marks as create-only (go-to-k/cdkd#9049). Candidates only: CloudFormation',
    'updated most measured ones in place. Refresh: `node --experimental-strip-types',
    'scripts/refresh-api-create-only-candidates.ts <botocore data directory>`.',
  ];
  writeFileSync(API_CREATE_ONLY_FIXTURE, `${JSON.stringify({ _comment, types }, null, 2)}\n`);
  process.stdout.write(`${Object.values(types).flat().length} candidates, ${Object.keys(types).length} types\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]);
}
