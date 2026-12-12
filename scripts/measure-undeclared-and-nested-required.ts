/**
 * Measure, for every registry type, which undeclared properties and which
 * missing nested `required` members CloudFormation refuses (go-to-k/cdkd#8099),
 * and write:
 *
 * - `tests/fixtures/cfn-undeclared-measured.json`: per type, whether an
 *   undeclared TOP-level key was refused, and which CLOSED nested object paths
 *   refused an undeclared member (`undeclared-properties.ts`,
 *   `nested-undeclared-properties.ts`);
 * - `tests/fixtures/cfn-nested-required-measured.json`: per nested path with a
 *   `required` list, the members CloudFormation named as missing when the
 *   object was declared without them (`nested-required.ts`).
 *
 * Method (#8082's, `scripts/measure-top-level-required.ts`): CREATE change sets
 * that are never executed, so nothing is created; the only AWS object is one
 * stack shell per worker in `REVIEW_IN_PROGRESS`, deleted at the end. Early
 * validation reports each violation as a `VALIDATION_ERROR` event with its
 * JSON pointer (`ValidationPath`): `Unsupported property [X]` for an
 * undeclared member, `Required property [X] not found` for a missing one.
 *
 * Each change set holds ONE type (measured 2026-12-11: a type CloudFormation
 * does not validate early turns validation off for the whole template). The
 * type's template declares {@link PROBE_KEY} at the top level and, at each
 * measured nested path ("site"), an object with none of its required members
 * and, when the object is closed, {@link PROBE_KEY}. A change set reports at
 * most 50 validation errors, so a type's sites are split over several change
 * sets ({@link planChunks}), each predicting at most {@link CHUNK_BUDGET}
 * errors, and no site in a change set sits under another one (that would
 * declare a required member of the outer one). A change set that still
 * reports 50 is recorded `truncated`; what it did not name is not refused.
 *
 * Usage (network + AWS credentials, us-east-1, NOT part of gen:all-matrices):
 *   AWS_REGION=us-east-1 node --experimental-strip-types scripts/measure-undeclared-and-nested-required.ts
 * Completed types are appended to `<output>.partial.jsonl`, so an interrupted
 * run resumes. `MEASURE_TYPES=<type>,<type>` measures only those and prints
 * the rows without writing anything. Then `vp run gen:top-level-required && vp run gen:nested-required
 * && vp run gen:closed-object-members`.
 */
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DeleteChangeSetCommand,
  DeleteStackCommand,
  DescribeChangeSetCommand,
  type DescribeChangeSetCommandOutput,
  DescribeEventsCommand,
  type DescribeEventsCommandOutput,
  type OperationEvent,
} from '@aws-sdk/client-cloudformation';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name: string): string => resolve(repoRoot, 'tests/fixtures', name);
export const UNDECLARED_MEASURED_PATH = fixture('cfn-undeclared-measured.json');
export const NESTED_REQUIRED_MEASURED_PATH = fixture('cfn-nested-required-measured.json');
const PARTIAL = fixture('cfn-undeclared-and-nested-required.partial.jsonl');
const REGION = 'us-east-1';
const BUNDLE_URL = `https://schema.cloudformation.${REGION}.amazonaws.com/CloudformationSchema.zip`;
/** Parallel workers, each with its own stack shell. */
const WORKERS = 6;
/** A key no registry schema declares. */
export const PROBE_KEY = 'CdkdUndeclaredProbe';
/** Predicted validation errors per change set; CloudFormation stops at 50. */
export const CHUNK_BUDGET = 40;
const CFN_ERROR_CAP = 50;
const REQUIRED_MESSAGE = /^Required property \[([^\]]+)\] not found$/;
const UNSUPPORTED_MESSAGE = /^Unsupported property \[([^\]]+)\]$/;
/**
 * The resource handler schema's early validation lists every violation in one
 * event: `Resource failed early property validation due to: [#/A/0: required
 * key [X] not found, #: extraneous key [Y] is not permitted, ...]`.
 */
const AGGREGATED_MESSAGE = /^Resource failed early property validation due to: \[(.*)\]$/s;
const AGGREGATED_ITEM =
  /^(#[^:\s]*): (?:required key \[([^\]]+)\] not found|extraneous key \[([^\]]+)\] is not permitted)$/;
/** A JSON pointer below `Properties` as a dotted, array-transparent path. */
const toPath = (pointer: string): string =>
  pointer
    .split('/')
    .filter((s) => s !== '' && !/^\d+$/.test(s))
    .join('.');

type SchemaNode = Record<string, unknown>;

/** What one type's change sets measure. */
export interface TypeSites {
  /** Nested path -> the members its object requires. */
  readonly required: Readonly<Record<string, readonly string[]>>;
  /** Closed nested object paths. */
  readonly closed: ReadonlySet<string>;
  /** The type's top-level required list (predicted errors only). */
  readonly topRequired: readonly string[];
}

/** One change set: the sites it measures. */
export type Chunk = readonly string[];

const isNode = (v: unknown): v is SchemaNode => typeof v === 'object' && v !== null && !Array.isArray(v);
const isUnder = (path: string, ancestor: string): boolean => path.startsWith(`${ancestor}.`);
const prefixes = (path: string): string[] => {
  const segs = path.split('.');
  return segs.slice(0, -1).map((_, i) => segs.slice(0, i + 1).join('.'));
};

/** Errors a site predicts: its required members, plus the probe on a closed object. */
function siteErrors(sites: TypeSites, site: string): number {
  return (sites.required[site]?.length ?? 0) + (sites.closed.has(site) ? 1 : 0);
}

/**
 * Split a type's sites over change sets: first fit, each change set predicting
 * at most {@link CHUNK_BUDGET} errors (the top-level probe and required list,
 * every site's own, and every enclosing object's required list, counted
 * whole), and no site under another site of the same change set. A site
 * predicting more than the budget alone gets a change set of its own.
 */
export function planChunks(sites: TypeSites): Chunk[] {
  const all = [...new Set([...Object.keys(sites.required), ...sites.closed])].sort();
  const base = 1 + sites.topRequired.length;
  const chunks: Array<{ sites: string[]; errors: number; ancestors: Set<string> }> = [];
  for (const site of all) {
    const own = siteErrors(sites, site);
    let placed = false;
    for (const chunk of chunks) {
      if (chunk.sites.some((s) => isUnder(s, site) || isUnder(site, s))) continue;
      const added = prefixes(site).filter((a) => !chunk.ancestors.has(a));
      const extra = own + added.reduce((n, a) => n + (sites.required[a]?.length ?? 0), 0);
      if (chunk.errors + extra > CHUNK_BUDGET) continue;
      chunk.sites.push(site);
      chunk.errors += extra;
      for (const a of added) chunk.ancestors.add(a);
      placed = true;
      break;
    }
    if (!placed) {
      const ancestors = new Set(prefixes(site));
      const errors =
        base + own + [...ancestors].reduce((n, a) => n + (sites.required[a]?.length ?? 0), 0);
      chunks.push({ sites: [site], errors, ancestors });
    }
  }
  return chunks.length > 0 ? chunks.map((c) => c.sites) : [[]];
}

/** Follow `$ref`s to the definition a node names. */
function deref(schema: SchemaNode, node: unknown, depth = 0): SchemaNode | undefined {
  if (!isNode(node) || depth > 32) return undefined;
  const ref = node['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
    const defs = isNode(schema['definitions']) ? schema['definitions'] : {};
    const name = ref.slice('#/definitions/'.length);
    const target = Object.hasOwn(defs, name) ? defs[name] : undefined;
    if (!isNode(node['properties'])) return deref(schema, target, depth + 1);
  }
  return node;
}

function isArrayNode(node: SchemaNode): boolean {
  const type = node['type'];
  if (type === 'array') return true;
  if (Array.isArray(type)) return type.includes('array') && !type.includes('object');
  return type === undefined && isNode(node['items']);
}

/** The schema node of member `name` of `node`, looking through combinator arms. */
function memberOf(schema: SchemaNode, node: SchemaNode, name: string, depth = 0): unknown {
  if (depth > 8) return undefined;
  const props = node['properties'];
  if (isNode(props) && Object.hasOwn(props, name)) return props[name];
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    const arms = node[key];
    if (!Array.isArray(arms)) continue;
    for (const arm of arms) {
      const resolved = deref(schema, arm);
      const found = resolved && memberOf(schema, resolved, name, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Per path prefix of `path`, how many arrays wrap the object there (`0` for a
 * plain object), or `undefined` when the schema does not reach the path.
 */
export function arrayDepths(schema: SchemaNode, path: string): number[] | undefined {
  const depths: number[] = [];
  let node: SchemaNode | undefined = schema;
  for (const seg of path.split('.')) {
    const member = node && memberOf(schema, node, seg);
    let at = deref(schema, member);
    if (!at) return undefined;
    let depth = 0;
    while (isArrayNode(at) && depth < 4) {
      const items = deref(schema, at['items']);
      if (!items) return undefined;
      at = items;
      depth++;
    }
    depths.push(depth);
    node = at;
  }
  return depths;
}

/**
 * The `Properties` of one change set: {@link PROBE_KEY} at the top level,
 * each site an object with no member but the probe (closed sites only), the
 * enclosing objects holding nothing but the path to it. A site the schema does
 * not reach is left out and returned in `unbuilt` (unmeasured).
 */
export function buildProperties(
  schema: SchemaNode,
  sites: TypeSites,
  chunk: Chunk
): { properties: Record<string, unknown>; unbuilt: string[] } {
  const root: Record<string, unknown> = { [PROBE_KEY]: 'x' };
  const unbuilt: string[] = [];
  for (const site of chunk) {
    const depths = arrayDepths(schema, site);
    if (!depths) {
      unbuilt.push(site);
      continue;
    }
    let holder = root;
    site.split('.').forEach((seg, i) => {
      if (!isNode(holder[seg]) && !Array.isArray(holder[seg])) {
        let value: unknown = {};
        for (let d = 0; d < depths[i]!; d++) value = [value];
        holder[seg] = value;
      }
      let inner: unknown = holder[seg];
      while (Array.isArray(inner)) inner = inner[0];
      holder = inner as Record<string, unknown>;
    });
    if (sites.closed.has(site)) holder[PROBE_KEY] = 'x';
  }
  return { properties: root, unbuilt };
}

/** One change set's refusals, keyed by dotted array-transparent path (`''` = top level). */
export interface Refusals {
  readonly unsupported: Map<string, Set<string>>;
  readonly required: Map<string, Set<string>>;
  readonly other: Set<string>;
  readonly count: number;
}

/** Fold a change set's `VALIDATION_ERROR` events for logical id `R`. */
export function foldEvents(events: readonly OperationEvent[]): Refusals {
  const unsupported = new Map<string, Set<string>>();
  const required = new Map<string, Set<string>>();
  const other = new Set<string>();
  let count = 0;
  const add = (map: Map<string, Set<string>>, path: string, name: string): void => {
    map.set(path, (map.get(path) ?? new Set()).add(name));
  };
  for (const e of events) {
    if (e.EventType !== 'VALIDATION_ERROR') continue;
    count++;
    const reason = e.ValidationStatusReason ?? '';
    const pointer = e.ValidationPath ?? '';
    const prefix = '/Resources/R/Properties';
    // A WARN-mode event does not fail the change set: no refusal.
    if (e.ValidationFailureMode === 'WARN') {
      other.add(`WARN ${e.ValidationName ?? '?'}: ${reason}`);
      continue;
    }
    if (e.ValidationName !== 'PROPERTY_VALIDATION' || !(pointer === prefix || pointer.startsWith(`${prefix}/`))) {
      other.add(`${e.ValidationName ?? '?'}: ${reason}`);
      continue;
    }
    const aggregated = AGGREGATED_MESSAGE.exec(reason);
    if (aggregated) {
      // One event listing every violation as `#/<pointer>: <message>`.
      for (const item of aggregated[1]!.split(/, (?=#)/)) {
        const m = AGGREGATED_ITEM.exec(item);
        if (!m) {
          other.add(`${e.ValidationName}: ${item}`);
          continue;
        }
        const path = toPath(m[1]!.slice(1));
        if (m[2] !== undefined) add(required, path, m[2]);
        else add(unsupported, path, m[3]!);
      }
      continue;
    }
    const segs = pointer
      .slice(prefix.length)
      .split('/')
      .filter((s) => s !== '' && !/^\d+$/.test(s));
    const unsupportedMatch = UNSUPPORTED_MESSAGE.exec(reason);
    const requiredMatch = REQUIRED_MESSAGE.exec(reason);
    if (unsupportedMatch) {
      // The pointer names the object, or the member itself.
      if (segs[segs.length - 1] === unsupportedMatch[1]) segs.pop();
      add(unsupported, segs.join('.'), unsupportedMatch[1]!);
    } else if (requiredMatch) {
      add(required, segs.join('.'), requiredMatch[1]!);
    } else {
      other.add(`${e.ValidationName}: ${reason}`);
    }
  }
  return { unsupported, required, other, count };
}

/** One type's undeclared-property measurement. */
export type UndeclaredMeasurement =
  | {
      /** The top-level probe was refused. */
      readonly refused: boolean;
      /** Closed nested object paths, split by whether the probe member was refused. */
      readonly nested?: { readonly refused: readonly string[]; readonly accepted: readonly string[] };
      /**
       * The first change set raised no validation event although it held an
       * object to refuse: the rest were not sent, and are recorded unrefused.
       */
      readonly notValidated?: true;
      /** A change set reported CloudFormation's 50-error cap. */
      readonly truncated?: true;
      /** Sites the schema walk could not build a template for (unmeasured). */
      readonly unbuilt?: readonly string[];
      /** Any other validation message (reviewed in the population test). */
      readonly other?: readonly string[];
    }
  | { readonly unrecognized: true };

/** One type's nested-required measurement. */
export type NestedRequiredMeasurement =
  | {
      readonly paths: Readonly<
        Record<string, { readonly required: readonly string[]; readonly refused: readonly string[] }>
      >;
    }
  | { readonly unrecognized: true }
  | { readonly unmodelled: true };

/** Fold one type's change-set results into its two measurement rows. */
export function measurementsOf(
  sites: TypeSites,
  results: ReadonlyArray<{ chunk: Chunk; refusals: Refusals; unbuilt: readonly string[] }>,
  notValidated = false
): { undeclared: UndeclaredMeasurement; nested: Record<string, { required: string[]; refused: string[] }> } {
  let refused = false;
  let truncated = false;
  const other = new Set<string>();
  const unbuilt: string[] = [];
  const nestedRefused: string[] = [];
  const nestedAccepted: string[] = [];
  const nested: Record<string, { required: string[]; refused: string[] }> = {};
  for (const { chunk, refusals, unbuilt: skipped } of results) {
    if (refusals.unsupported.get('')?.has(PROBE_KEY)) refused = true;
    if (refusals.count >= CFN_ERROR_CAP) truncated = true;
    for (const m of refusals.other) other.add(m);
    unbuilt.push(...skipped);
    for (const site of chunk) {
      if (skipped.includes(site)) continue;
      if (sites.closed.has(site)) {
        (refusals.unsupported.get(site)?.has(PROBE_KEY) ? nestedRefused : nestedAccepted).push(site);
      }
      const required = sites.required[site];
      if (required) {
        const named = refusals.required.get(site) ?? new Set();
        nested[site] = { required: [...required], refused: required.filter((m) => named.has(m)) };
      }
    }
  }
  const sorted = (xs: string[]): string[] => [...xs].sort();
  return {
    undeclared: {
      refused,
      ...(sites.closed.size > 0
        ? { nested: { refused: sorted(nestedRefused), accepted: sorted(nestedAccepted) } }
        : {}),
      ...(truncated ? { truncated: true as const } : {}),
      ...(notValidated ? { notValidated: true as const } : {}),
      ...(unbuilt.length > 0 ? { unbuilt: sorted(unbuilt) } : {}),
      ...(other.size > 0 ? { other: sorted([...other]).slice(0, 20) } : {}),
    },
    nested,
  };
}

/** One measurement file per line per type, so a re-measurement diffs per type. */
export function serializeMeasurements(header: Record<string, unknown>, types: Record<string, unknown>): string {
  const lines = ['{'];
  for (const [k, v] of Object.entries(header)) lines.push(`  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  lines.push('  "types": {');
  const entries = Object.entries(types).sort(([a], [b]) => a.localeCompare(b));
  entries.forEach(([type, row], i) => {
    lines.push(`    ${JSON.stringify(type)}: ${JSON.stringify(row)}${i < entries.length - 1 ? ',' : ''}`);
  });
  lines.push('  }', '}', '');
  return lines.join('\n');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * `cfn.send` retried on a throttle or a dropped connection until it passes:
 * the account is shared with parallel runs, and neither is a result. The SDK's own retry
 * quota is shared by every worker and runs dry under a burst.
 */
export async function send<T = unknown>(cfn: CloudFormationClient, command: object): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await cfn.send(command as never)) as T;
    } catch (err) {
      const e = err as { name?: string; message?: string };
      const throttled = e.name === 'Throttling' || e.name === 'ThrottlingException' || /Rate exceeded/.test(e.message ?? '');
      // A dropped connection (`socket hang up`, ECONNRESET) is no answer either.
      const transient = /socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|TimeoutError/.test(`${e.name ?? ''} ${e.message ?? ''}`);
      if (!(throttled || transient) || attempt >= 30) throw err;
      await sleep(Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)) * (0.5 + Math.random()));
    }
  }
}

/** Wait until a change set has left CREATE_PENDING / CREATE_IN_PROGRESS (or is gone), at most 5 minutes. */
async function settledChangeSet(cfn: CloudFormationClient, stackName: string, name: string): Promise<void> {
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    let status: string | undefined;
    try {
      status = (
        await send<DescribeChangeSetCommandOutput>(
          cfn,
          new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: name })
        )
      ).Status;
    } catch (err) {
      if ((err as Error).name === 'ChangeSetNotFoundException') return;
      throw err;
    }
    if (status !== 'CREATE_PENDING' && status !== 'CREATE_IN_PROGRESS') return;
    if (Date.now() > deadline) throw new Error(`change set ${name} still ${status} after 5 minutes`);
    await sleep(3000);
  }
}

/** Delete a change set; one a retried call already deleted is gone, as wanted. */
async function deleteChangeSet(cfn: CloudFormationClient, stackName: string, name: string): Promise<void> {
  try {
    await send(cfn, new DeleteChangeSetCommand({ StackName: stackName, ChangeSetName: name }));
  } catch (err) {
    if ((err as Error).name !== 'ChangeSetNotFoundException') throw err;
  }
}

/** One change set; `unrecognized` when the region does not know the type. */
export async function runChangeSet(
  cfn: CloudFormationClient,
  stackName: string,
  name: string,
  type: string,
  properties: Record<string, unknown>
): Promise<'unrecognized' | readonly OperationEvent[]> {
  try {
    await send(
      cfn,
      new CreateChangeSetCommand({
        StackName: stackName,
        ChangeSetName: name,
        ChangeSetType: 'CREATE',
        Capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'],
        TemplateBody: JSON.stringify({ Resources: { R: { Type: type, Properties: properties } } }),
      })
    );
  } catch (err) {
    if (/Unrecognized resource types/.test((err as Error).message)) return 'unrecognized';
    if ((err as Error).name !== 'AlreadyExistsException') throw err;
    // The name is taken: by this call's own retry after a dropped connection,
    // or by an older run's change set left under a reused MEASURE_TAG, whose
    // events would be another type's. Replace it either way.
    await settledChangeSet(cfn, stackName, name);
    await deleteChangeSet(cfn, stackName, name);
    await send(
      cfn,
      new CreateChangeSetCommand({
        StackName: stackName,
        ChangeSetName: name,
        ChangeSetType: 'CREATE',
        Capabilities: ['CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM', 'CAPABILITY_AUTO_EXPAND'],
        TemplateBody: JSON.stringify({ Resources: { R: { Type: type, Properties: properties } } }),
      })
    );
  }
  let status: string | undefined;
  let reason = '';
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const d = await send<DescribeChangeSetCommandOutput>(cfn, new DescribeChangeSetCommand({ StackName: stackName, ChangeSetName: name }));
    status = d.Status;
    reason = d.StatusReason ?? '';
    if (status === 'FAILED' || status === 'CREATE_COMPLETE') break;
    if (status !== 'CREATE_PENDING' && status !== 'CREATE_IN_PROGRESS') {
      throw new Error(`change set ${name} (${type}) reached ${status ?? 'no status'}: ${reason}`);
    }
    if (Date.now() > deadline) throw new Error(`change set ${name} (${type}) still ${status} after 5 minutes`);
    await sleep(3000);
  }
  const events: OperationEvent[] = [];
  if (status === 'FAILED') {
    let token: string | undefined;
    do {
      const page = await send<DescribeEventsCommandOutput>(
        cfn,
        new DescribeEventsCommand({ StackName: stackName, ChangeSetName: name, NextToken: token })
      );
      events.push(...(page.OperationEvents ?? []));
      token = page.NextToken;
    } while (token);
    if (!events.some((e) => e.EventType === 'VALIDATION_ERROR')) {
      await deleteChangeSet(cfn, stackName, name);
      if (/Unrecognized resource types/.test(reason)) return 'unrecognized';
      throw new Error(`change set ${name} (${type}) FAILED with no validation event: ${reason}`);
    }
  }
  await deleteChangeSet(cfn, stackName, name);
  return events;
}

type Capture<T> = { types: Record<string, T> };
const readCapture = <T>(name: string): Record<string, T> =>
  (JSON.parse(readFileSync(fixture(name), 'utf8')) as Capture<T>).types;

async function main(): Promise<void> {
  const { downloadSchemaBundle, readSchemaBundle } = await import('./refresh-cfn-schemas.mjs');
  const schemas = new Map<string, SchemaNode>();
  for (const json of readSchemaBundle(await downloadSchemaBundle(BUNDLE_URL)).values()) {
    const schema = JSON.parse(json) as SchemaNode;
    if (typeof schema['typeName'] === 'string') schemas.set(schema['typeName'], schema);
  }
  const population = Object.keys(readCapture<string[][]>('cfn-registry-top-level-properties.json'));
  const nestedCapture = readCapture<Record<string, string[]> | null>('cfn-registry-nested-required.json');
  const closedCapture = readCapture<Record<string, string[]>>('cfn-registry-closed-objects.json');
  const topRequired = readCapture<string[][]>('cfn-registry-top-level-required.json');

  const undeclared: Record<string, UndeclaredMeasurement> = {};
  const nestedRequired: Record<string, NestedRequiredMeasurement> = {};
  if (existsSync(PARTIAL)) {
    for (const line of readFileSync(PARTIAL, 'utf8').split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line) as { type: string; undeclared: UndeclaredMeasurement; nested?: NestedRequiredMeasurement };
      undeclared[row.type] = row.undeclared;
      if (row.nested) nestedRequired[row.type] = row.nested;
    }
  }
  const cfn = new CloudFormationClient({ region: REGION, maxAttempts: 12 });
  const tag = process.env['MEASURE_TAG'] ?? String(Date.now());
  // MEASURE_TYPES=a,b: measure only those, print the rows, write nothing.
  const only = process.env['MEASURE_TYPES']?.split(',').filter(Boolean);
  const types = only ?? population.filter((t) => undeclared[t] === undefined);
  // One job per CHANGE SET, so a type with hundreds (QuickSight) spreads over
  // every worker; a type's row is written once its last change set returns.
  interface TypeState {
    readonly sites: TypeSites;
    readonly results: Array<{ chunk: Chunk; refusals: Refusals; unbuilt: string[] }>;
    readonly first: Chunk;
    readonly rest: Chunk[];
    left: number;
    unrecognized: boolean;
    notValidated: boolean;
    /** A stop left change sets of this type unsent: never written as measured. */
    incomplete: boolean;
  }
  const state = new Map<string, TypeState>();
  const queue: Array<{ type: string; chunk: Chunk }> = [];
  for (const type of types) {
    const sites: TypeSites = {
      required: nestedCapture[type] ?? {},
      closed: new Set(Object.keys(closedCapture[type] ?? {})),
      topRequired: (topRequired[type] ?? []).map((p) => p[0]!),
    };
    const [first, ...rest] = planChunks(sites);
    state.set(type, { sites, results: [], first: first!, rest, left: 1, unrecognized: false, notValidated: false, incomplete: false });
    queue.push({ type, chunk: first! });
  }
  const total = queue.length;
  let done = 0;
  let stopped = false;
  const stop = (): void => {
    stopped = true; // workers finish their change set, then delete their shells
    queue.length = 0;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const finish = (type: string, st: TypeState): void => {
    const nestedRow = nestedCapture[type];
    let row: { type: string; undeclared: UndeclaredMeasurement; nested?: NestedRequiredMeasurement };
    if (st.unrecognized) {
      row = { type, undeclared: { unrecognized: true } };
      if (nestedRow === null || (nestedRow && Object.keys(nestedRow).length > 0)) {
        row.nested = { unrecognized: true };
      }
    } else {
      const m = measurementsOf(st.sites, st.results, st.notValidated);
      row = { type, undeclared: m.undeclared };
      if (nestedRow === null) row.nested = { unmodelled: true };
      else if (Object.keys(nestedRow ?? {}).length > 0) row.nested = { paths: m.nested };
    }
    undeclared[type] = row.undeclared;
    if (row.nested) nestedRequired[type] = row.nested;
    if (only) process.stdout.write(`${JSON.stringify(row)}\n`);
    else appendFileSync(PARTIAL, `${JSON.stringify(row)}\n`);
  };
  const worker = async (w: number): Promise<void> => {
    const stackName = `cdkd-measure-undeclared-${tag}-w${w}`;
    let n = 0;
    try {
      for (let job = queue.shift(); job !== undefined && !stopped; job = queue.shift()) {
        const st = state.get(job.type)!;
        if (!st.unrecognized) {
          const { properties, unbuilt } = buildProperties(schemas.get(job.type) ?? {}, st.sites, job.chunk);
          const events = await runChangeSet(cfn, stackName, `m${n++}`, job.type, properties);
          if (events === 'unrecognized') st.unrecognized = true;
          else {
            const refusals = foldEvents(events);
            st.results.push({ chunk: job.chunk, refusals, unbuilt });
            if (job.chunk === st.first) {
              // A type's first change set named nothing at all although it held
              // a nested object with something to refuse: its other change sets
              // are not sent (Lex Bot, 133 change sets), and their objects are
              // recorded unrefused. That fails open: a type whose first change
              // set happens to name nothing is left unchecked, never refused.
              const built = job.chunk.filter((site) => !unbuilt.includes(site));
              if (refusals.count === 0 && built.some((site) => siteErrors(st.sites, site) > 0)) {
                st.notValidated = true;
                for (const chunk of st.rest) {
                  st.results.push({ chunk, refusals: foldEvents([]), unbuilt: [] });
                }
              } else if (!stopped) {
                st.left += st.rest.length;
                queue.unshift(...st.rest.map((chunk) => ({ type: job.type, chunk })));
              } else if (st.rest.length > 0) {
                st.incomplete = true;
              }
            }
          }
        }
        if (--st.left === 0 && !st.incomplete) finish(job.type, st);
        if (++done % 100 === 0) process.stderr.write(`change sets ${done}/${total}\n`);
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
  if (Object.keys(undeclared).length !== population.length) {
    throw new Error(`measured ${Object.keys(undeclared).length} of ${population.length} types`);
  }
  const header = (comment: string[]) => ({
    _comment: comment,
    region: REGION,
    measuredOn: new Date().toISOString().slice(0, 10),
    evidence: '#8099',
  });
  for (const [path, comment, types] of [
    [
      UNDECLARED_MEASURED_PATH,
      [
        'Per type of tests/fixtures/cfn-registry-top-level-properties.json: whether a CREATE change set',
        '(never executed) refused an undeclared top-level key (`Unsupported property`), and per closed',
        'nested object path of tests/fixtures/cfn-registry-closed-objects.json whether it refused an',
        'undeclared member there. Written by scripts/measure-undeclared-and-nested-required.ts',
        '(go-to-k/cdkd#8099); read by scripts/gen-top-level-required.ts and gen-closed-object-members.ts.',
      ],
      undeclared,
    ],
    [
      NESTED_REQUIRED_MEASURED_PATH,
      [
        'Per type of tests/fixtures/cfn-registry-nested-required.json with a nested required list: per',
        'path, the members a CREATE change set (never executed) named as missing (`Required property',
        '[X] not found`) when the object declared none of them. Written by',
        'scripts/measure-undeclared-and-nested-required.ts (go-to-k/cdkd#8099); read by',
        'scripts/gen-nested-required.ts.',
      ],
      nestedRequired,
    ],
  ] as const) {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, serializeMeasurements(header([...comment]), types));
    renameSync(tmp, path);
  }
  rmSync(PARTIAL);
  process.stderr.write(`wrote ${population.length} types\n`);
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    process.stderr.write(`measure-undeclared-and-nested-required: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
