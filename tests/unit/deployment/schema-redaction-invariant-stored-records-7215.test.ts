import { describe, it, expect, expectTypeOf, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { markSameGenerationBag, type RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import { carriedRecordsHoldNoEchoPlaintext } from '../../../src/deployment/deploy-engine/carried-noecho.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT, type ResourceState, type StackState } from '../../../src/types/state.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { at, casesOf, placed, type Case, type Shape } from './schema-redaction-cases.js';

vi.mock('../../../src/utils/logger.js', () => {
  const child = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...child, child: () => child }) };
});
const ssmValues = new Map<string, string>();
const ssmSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: { send: ssmSend },
  }),
}));

import { scrubStack } from '../../../src/cli/commands/scrub.js';

type StoredRecordKind<S = StackState> = {
  [K in keyof S]-?: K extends 'resources'
    ? never
    : NonNullable<S[K]> extends readonly (infer E)[]
      ? E extends { state: ResourceState }
        ? K
        : never
      : NonNullable<S[K]> extends Record<string, ResourceState>
        ? K
        : never;
}[keyof S];

const CONTAINERS: {
  readonly [K in StoredRecordKind]: (logicalId: string, state: ResourceState) => NonNullable<StackState[K]>[number];
} = {
  orphans: (logicalId, state) => ({ logicalId, orphanedAt: 1, state }),
  supersededResources: (logicalId, state) => ({ logicalId, supersededAt: 1, state }),
};
const KINDS = Object.keys(CONTAINERS).sort() as StoredRecordKind[];

const STACK = 'Stk7215';
type Form = 'whole' | 'embedded' | 'noecho' | 'noecho-embedded' | 'subfloor' | 'subfloor-embedded' | 'twin';
const FORMS: readonly Form[] = ['whole', 'embedded', 'noecho', 'noecho-embedded', 'subfloor', 'subfloor-embedded', 'twin'];
const isNoEcho = (form: Form): boolean => form.startsWith('noecho') || form.startsWith('subfloor');
const isEmbedded = (form: Form): boolean => form.endsWith('embedded');
const TWIN_KEY = 'Twin7151';
const ECHO_KEY = 'ReadbackOnly7061';
const STRIDES: Readonly<Record<'deploy-save' | 'no-change-save' | 'scrub', number>> = {
  'deploy-save': 4,
  'no-change-save': 4,
  scrub: 40,
};

interface Seeded {
  readonly logicalId: string;
  readonly plaintext: string;
  readonly template: CloudFormationTemplate;
  readonly source: Record<string, unknown>;
  readonly resolved: Record<string, unknown>;
  readonly secrets: RecordedSecretValues;
}

/** `~` appears in no type, path or id, so these values collide with no other text of a record. */
function subfloorValue(n: number): string {
  const letters = 'bcdfghjkmnpqrstvwxz';
  return `~${letters[n % letters.length]}${letters[Math.floor(n / letters.length) % letters.length]}`;
}

function templateOf(c: Case, logicalId: string, source: Record<string, unknown>): CloudFormationTemplate {
  return {
    Parameters: { SecretParam: { Type: 'String', NoEcho: true } },
    Resources: { [logicalId]: { Type: c.type, Properties: source } },
  } as unknown as CloudFormationTemplate;
}

async function seeded(c: Case, tag: string, form: Form, logicalId: string, n: number): Promise<Seeded> {
  const plaintext = form.startsWith('subfloor') ? subfloorValue(n) : `inv7215-pl4intext-${tag}-${logicalId}-${form}`;
  const name = `/inv7215/${tag}/${logicalId}/${form}`;
  ssmValues.set(name, plaintext);
  ssmValues.set(`${name}/twin`, plaintext);
  const reference = `{{resolve:ssm-secure:${name}}}`;
  const valueSource: unknown = isNoEcho(form)
    ? isEmbedded(form)
      ? { 'Fn::Join': ['', ['pre-', { Ref: 'SecretParam' }, '-post']] }
      : { Ref: 'SecretParam' }
    : form === 'embedded'
      ? `pre-${reference}-post`
      : reference;
  const source = placed(c.path, valueSource);
  if (form === 'twin') source[TWIN_KEY] = `{{resolve:ssm-secure:${name}/twin}}`;
  const template = templateOf(c, logicalId, source);
  const secrets: RecordedSecretValues = new Map();
  const context = {
    template,
    resources: {},
    parameters: { SecretParam: plaintext },
    recordedSecretValues: secrets,
  } as unknown as ResolverContext;
  const resolved = (await new IntrinsicFunctionResolver().resolve(source, context)) as Record<string, unknown>;
  return { logicalId, plaintext, template, source, resolved, secrets };
}

function echoOf(c: Case, s: Seeded, form: Form): unknown {
  return form === 'subfloor' ? undefined : at(s.resolved, c.path);
}

type Stored = 'minted' | 'current' | 'older' | 'plain';

function mintedRecord(c: Case, s: Seeded, form: Form, physicalId: string): ResourceState {
  const echo = echoOf(c, s, form);
  return {
    physicalId,
    resourceType: c.type,
    properties: markWrittenFromDeployedTemplate(markSameGenerationBag(structuredClone(s.resolved))),
    attributes: echo === undefined ? {} : { Echo: echo },
    observedProperties: markSameGenerationBag({
      ...structuredClone(s.resolved),
      ...(echo !== undefined && { [ECHO_KEY]: echo }),
    }),
  };
}

function engineFor(seeds: readonly Seeded[], type: string, template: CloudFormationTemplate): DeployEngine {
  const engine = new DeployEngine({} as never, {} as never, {} as never, {} as never, {} as never, { dryRun: false }, 'us-east-1');
  for (const s of seeds) {
    engine.secretsRun.perResourceTemplateProps.set(s.logicalId, s.source);
    engine.secretsRun.perResourceResolvedType.set(s.logicalId, type);
    engine.secretsRun.perResourceSecrets.set(s.logicalId, s.secrets);
  }
  engine.noEchoRun.constructPathTemplate = template;
  return engine;
}

function redacted(engine: DeployEngine, state: StackState): StackState {
  return (engine as unknown as { redactStateForPersist(s: StackState): StackState }).redactStateForPersist(state);
}

function stateOf(
  resources: Record<string, ResourceState>,
  rows: ReadonlyArray<Pick<Row, 'kind' | 'logicalId' | 'record'>>
): StackState {
  const state: StackState = { version: STATE_SCHEMA_VERSION_CURRENT, stackName: STACK, region: 'us-east-1', resources, outputs: {}, lastModified: 0 };
  for (const kind of KINDS) {
    const entries = rows.filter((r) => r.kind === kind).map((r) => CONTAINERS[kind](r.logicalId, r.record));
    if (entries.length > 0) (state as unknown as Record<string, unknown>)[kind] = entries;
  }
  return state;
}

function currentRecord(c: Case, s: Seeded, form: Form, physicalId: string): ResourceState {
  const minted = mintedRecord(c, s, form, physicalId);
  const out = redacted(engineFor([s], c.type, s.template), stateOf({}, [{ kind: 'orphans', logicalId: s.logicalId, record: minted }]));
  return out.orphans![0]!.state;
}

function olderRecord(c: Case, s: Seeded, form: Form, physicalId: string): ResourceState {
  const minted = mintedRecord(c, s, form, physicalId);
  return {
    physicalId,
    resourceType: c.type,
    properties: isNoEcho(form) ? structuredClone(s.resolved) : structuredClone(s.source),
    attributes: structuredClone(minted.attributes),
    observedProperties: structuredClone(minted.observedProperties!),
  };
}

function plainRecord(c: Case, s: Seeded, form: Form, physicalId: string): ResourceState {
  const minted = mintedRecord(c, s, form, physicalId);
  return {
    physicalId,
    resourceType: c.type,
    properties: structuredClone(s.resolved),
    attributes: structuredClone(minted.attributes),
    observedProperties: structuredClone(minted.observedProperties!),
  };
}

const MAKE: Readonly<Record<Stored, (c: Case, s: Seeded, form: Form, physicalId: string) => ResourceState>> = {
  minted: mintedRecord,
  current: currentRecord,
  older: olderRecord,
  plain: plainRecord,
};

type Writer = 'deploy-save' | 'no-change-save' | 'scrub';
const WRITERS: readonly Writer[] = ['deploy-save', 'no-change-save', 'scrub'];
type Expect = 'clean' | 'reported';

interface Row {
  readonly kind: StoredRecordKind;
  readonly logicalId: string;
  readonly record: ResourceState;
  readonly stored: Stored;
  readonly plaintext: string;
  readonly expect: Expect;
}

function placementsOf(writer: Writer, form: Form): Array<{ stored: Stored; live: boolean; expect: Expect }> {
  switch (writer) {
    case 'deploy-save':
      return [
        { stored: 'minted', live: true, expect: 'clean' },
        { stored: 'older', live: true, expect: 'clean' },
        { stored: 'current', live: false, expect: 'clean' },
      ];
    case 'no-change-save':
      return [
        { stored: 'current', live: true, expect: 'clean' },
        ...(isNoEcho(form) ? [{ stored: 'older' as const, live: true, expect: 'clean' as const }] : []),
        { stored: 'current', live: false, expect: 'clean' },
      ];
    case 'scrub':
      return [
        { stored: 'plain', live: true, expect: 'clean' },
        { stored: 'older', live: true, expect: 'clean' },
        { stored: 'current', live: true, expect: 'clean' },
        { stored: 'older', live: false, expect: isNoEcho(form) ? 'reported' : 'clean' },
        { stored: 'current', live: false, expect: 'clean' },
      ];
  }
}

interface Scenario {
  readonly live: readonly Seeded[];
  readonly template: CloudFormationTemplate;
  readonly rows: readonly Row[];
}

/**
 * Each row has its own logical id and secret: an orphan list refuses two rows of one id. Today's
 * template declares `R<n>` but not `G<n>`.
 */
async function scenarioOf(writer: Writer, c: Case, index: number, form: Form): Promise<Scenario> {
  const tag = `${writer}-${index}`;
  const live: Seeded[] = [];
  const rows: Row[] = [];
  let n = 0;
  for (const kind of KINDS) {
    for (const p of placementsOf(writer, form)) {
      n++;
      const s = await seeded(c, tag, form, `${p.live ? 'R' : 'G'}${n}`, index * 64 + n);
      if (p.live) live.push(s);
      const physicalId = `physical-7215-${kind}-${p.stored}-${n}`;
      rows.push({ kind, logicalId: s.logicalId, record: MAKE[p.stored](c, s, form, physicalId), stored: p.stored, plaintext: s.plaintext, expect: p.expect });
    }
  }
  const template = {
    Parameters: { SecretParam: { Type: 'String', NoEcho: true } },
    Resources: Object.fromEntries(live.map((s) => [s.logicalId, s.template.Resources![s.logicalId]])),
  } as unknown as CloudFormationTemplate;
  return { live, template, rows };
}

function liveRecordFor(writer: Writer, c: Case, s: Seeded, form: Form): ResourceState {
  const physicalId = `physical-7215-live-${s.logicalId}`;
  return writer === 'deploy-save' ? mintedRecord(c, s, form, physicalId) : currentRecord(c, s, form, physicalId);
}

interface Written {
  readonly state: StackState;
  readonly unverifiable?: number;
  readonly reportedIds?: ReadonlySet<string>;
  readonly saved: boolean;
  readonly resaves?: boolean;
}

const stateBackend = {
  getState: vi.fn(),
  saveState: vi.fn(),
  purgeNoncurrentVersions: vi.fn(),
  listStacks: vi.fn(),
};
const lockManager = { acquireLockWithRetry: vi.fn(async () => undefined), releaseLock: vi.fn(async () => undefined) };
const scrubLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function written(writer: Writer, c: Case, form: Form, sc: Scenario): Promise<Written> {
  const resources = Object.fromEntries(sc.live.map((s) => [s.logicalId, liveRecordFor(writer, c, s, form)]));
  const input = stateOf(resources, sc.rows);
  switch (writer) {
    case 'deploy-save':
      return { state: redacted(engineFor(sc.live, c.type, sc.template), input), saved: true };
    case 'no-change-save': {
      const engine = engineFor([], c.type, sc.template);
      const gate = (state: StackState): boolean =>
        carriedRecordsHoldNoEchoPlaintext(engine, state.resources, state.orphans, supersededResourcesOf(state));
      if (!gate(input)) return { state: input, saved: false };
      const out = redacted(engine, input);
      return { state: out, saved: true, resaves: gate(out) };
    }
    case 'scrub': {
      stateBackend.getState.mockResolvedValue({ state: input, etag: 'etag-1' });
      stateBackend.saveState.mockClear();
      scrubLogger.warn.mockClear();
      const result = (await scrubStack(
        { stackName: STACK, template: sc.template } as never,
        'us-east-1',
        stateBackend as never,
        lockManager as never,
        { dryRun: false, logger: scrubLogger as never }
      ));
      const call = stateBackend.saveState.mock.calls.at(-1);
      return {
        state: call === undefined ? input : (call[2] as StackState),
        saved: call !== undefined,
        unverifiable: result.unverifiableNoEchoRecords ?? 0,
        reportedIds: new Set(
          scrubLogger.warn.mock.calls.flatMap(([line]) => {
            const match = /^The (?:orphan|superseded) record (\S+) \(/.exec(String(line));
            return match === null ? [] : [match[1]!];
          })
        ),
      };
    }
  }
}

function writtenRows(state: StackState, rows: readonly Row[]): Array<ResourceState | undefined> {
  return rows.map((row) => {
    const container = (state as unknown as Record<string, Array<{ state?: ResourceState }> | undefined>)[row.kind];
    return container?.find((entry) => entry.state?.physicalId === row.record.physicalId)?.state;
  });
}

interface Failure {
  readonly detail: string;
}

async function problemsFor(
  writer: Writer,
  c: Case,
  index: number,
  form: Form
): Promise<{ problems: string[]; rows: readonly Row[]; saved: boolean }> {
  const sc = await scenarioOf(writer, c, index, form);
  const problems: string[] = [];
  for (const row of sc.rows) {
    if (JSON.stringify(row.record).includes(row.plaintext) !== (row.stored !== 'current')) {
      problems.push(`${row.kind} ${row.stored}: the input does not hold what its shape claims`);
    }
  }
  const out = await written(writer, c, form, sc);
  const outRows = writtenRows(out.state, sc.rows);
  const reported = sc.rows.filter((r) => r.expect === 'reported');
  for (const [i, row] of sc.rows.entries()) {
    const label = `${row.kind} ${row.stored} ${row.logicalId.startsWith('R') ? 'in-template' : 'left-template'}`;
    const record = outRows[i];
    if (record === undefined) {
      problems.push(`${label}: record dropped`);
      continue;
    }
    if (row.expect === 'clean' && JSON.stringify(record).includes(row.plaintext)) problems.push(`${label}: plaintext persisted`);
  }
  const elsewhere = JSON.stringify(out.state, function (this: unknown, key, value: unknown) {
    if (key === 'state' && reported.some((r) => r.record.physicalId === (value as ResourceState | undefined)?.physicalId)) return undefined;
    return value;
  });
  for (const plaintext of new Set(sc.rows.filter((r) => r.expect === 'clean').map((r) => r.plaintext))) {
    if (elsewhere.includes(plaintext)) problems.push(`plaintext persisted in the written state`);
  }
  if (writer === 'no-change-save') {
    const owed = sc.rows.some((r) => r.stored === 'older');
    if (owed && !out.saved) problems.push('an older NoEcho record did not trigger the no-change save');
    if (out.resaves === true) problems.push('the saved state triggers the no-change save again');
  }
  if (writer === 'scrub') {
    const ids = out.reportedIds ?? new Set<string>();
    if (out.unverifiable !== ids.size) problems.push(`scrub counted ${String(out.unverifiable)} unverifiable record(s) and warned ${String(ids.size)}`);
    for (const row of sc.rows) {
      const label = `${row.kind} ${row.stored} ${row.logicalId.startsWith('R') ? 'in-template' : 'left-template'}`;
      if (row.expect === 'reported' && !ids.has(row.logicalId)) problems.push(`${label}: not reported unverifiable`);
      // Only an `older` reference-form record under `G` may be reported though clean: it looks
      // like a pre-v11 one.
      if ((row.logicalId.startsWith('R') || row.stored === 'current') && ids.has(row.logicalId)) {
        problems.push(`${label}: reported unverifiable`);
      }
    }
  }
  return { problems: [...new Set(problems)], rows: sc.rows, saved: out.saved };
}

function casesFor(writer: Writer, cases: readonly Case[]): Array<[number, Case]> {
  const byShape = new Map<Shape, number>();
  return [...cases.entries()].filter(([, c]) => {
    const shape = c.shapes[0]!;
    const k = byShape.get(shape) ?? 0;
    byShape.set(shape, k + 1);
    return k % STRIDES[writer] === 0;
  });
}

/**
 * Count only runs that wrote: a run that saved nothing returns its input, whose clean rows prove
 * nothing.
 */
async function failuresOf(
  writer: Writer,
  cases: readonly Case[]
): Promise<{ failures: Failure[]; placed: Map<string, number> }> {
  const failures: Failure[] = [];
  const placed = new Map<string, number>();
  for (const [index, c] of casesFor(writer, cases)) {
    for (const form of FORMS) {
      const { problems, rows, saved } = await problemsFor(writer, c, index, form);
      for (const row of saved ? rows : []) {
        const key = `${row.kind} ${row.expect}`;
        placed.set(key, (placed.get(key) ?? 0) + 1);
      }
      for (const problem of problems) {
        failures.push({ detail: `${c.type} ${c.path.join('/')} ${form}: ${problem}` });
      }
    }
  }
  return { failures, placed };
}

describe('schema redaction invariant: orphan and superseded records (go-to-k/cdkd#7215)', { timeout: CONTENDED_CASE_TIMEOUT_MS * 2 }, () => {
  const cases = casesOf();
  beforeEach(() => {
    ssmSend.mockReset();
    ssmSend.mockImplementation((command: { input: { Name: string } }) =>
      Promise.resolve({ Parameter: { Value: ssmValues.get(command.input.Name), Type: 'SecureString' } })
    );
    stateBackend.saveState.mockResolvedValue('etag-2');
    stateBackend.purgeNoncurrentVersions.mockResolvedValue(undefined);
    stateBackend.listStacks.mockResolvedValue([]);
  });

  it('the record kinds are the state type’s, and each writer’s population is above its floor', () => {
    expect(KINDS).toEqual(['orphans', 'supersededResources']);
    expectTypeOf<StoredRecordKind<StackState & { added7215?: Array<{ state: ResourceState }> }>>().toEqualTypeOf<
      'orphans' | 'supersededResources' | 'added7215'
    >();
    expectTypeOf<StoredRecordKind<StackState & { byId7215?: Record<string, ResourceState> }>>().toEqualTypeOf<
      'orphans' | 'supersededResources' | 'byId7215'
    >();
    const floors: Readonly<Record<Writer, number>> = { 'deploy-save': 500, 'no-change-save': 500, scrub: 50 };
    for (const writer of WRITERS) {
      const sample = casesFor(writer, cases);
      expect(sample.length).toBeGreaterThanOrEqual(floors[writer]);
      for (const shape of ['top-level', 'nested', 'array-item', 'map-value'] as const) {
        expect(sample.filter(([, c]) => c.shapes.includes(shape)).length).toBeGreaterThanOrEqual(writer === 'scrub' ? 2 : 25);
      }
      for (const form of FORMS) {
        expect(placementsOf(writer, form).length).toBeGreaterThanOrEqual(writer === 'no-change-save' ? 2 : 3);
      }
    }
  });

  const PLACED_FLOORS: Readonly<Record<Writer, Readonly<Record<string, number>>>> = {
    'deploy-save': { 'orphans clean': 10_000, 'supersededResources clean': 10_000 },
    'no-change-save': { 'orphans clean': 6_000, 'supersededResources clean': 6_000 },
    scrub: {
      'orphans clean': 1_500,
      'supersededResources clean': 1_500,
      'orphans reported': 150,
      'supersededResources reported': 150,
    },
  };

  it.each(WRITERS)('%s: no orphan or superseded record keeps its plaintext, and an unpositionable one is reported', async (writer) => {
    const { failures, placed } = await failuresOf(writer, cases);
    expect(failures.map((f) => f.detail).slice(0, 20)).toEqual([]);
    for (const [key, floor] of Object.entries(PLACED_FLOORS[writer])) {
      expect(placed.get(key) ?? 0, key).toBeGreaterThanOrEqual(floor);
    }
    for (const kind of KINDS) expect(placed.get(`${kind} clean`) ?? 0, kind).toBeGreaterThan(0);
  });
});
