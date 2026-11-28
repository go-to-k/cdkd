/**
 * go-to-k/cdkd#7215: the #7061 / #7151 schema redaction invariant
 * (`schema-redaction-invariant-7061.test.ts`,
 * `schema-redaction-invariant-holes-7151.test.ts`) over the records a stack
 * state persists OUTSIDE `state.resources`: rollback orphans
 * (`state.orphans[].state`) and superseded records
 * (`state.supersededResources[].state`).
 *
 * The record KINDS are read from the state type: {@link StoredRecordKind} is
 * every `StackState` field (other than `resources`, the #7061 population)
 * holding a `ResourceState` as a list of `{ state }` entries or a map of them
 * (the two shapes it detects), and {@link CONTAINERS} must name each, so
 * a new persisted container fails `vp run typecheck:test` (a CI step) until
 * it is placed here.
 *
 * The population is the #7061 cases (`schema-redaction-cases.ts`: every
 * write-only, secret-named and map-value path of every registry type), each in
 * every #7151 form, resolved by the REAL resolver. Each record is placed in
 * every container, under a logical id today's template still declares as its
 * type (`R<n>`, beside the live record of that id) and under one it no longer
 * declares (`G<n>`). Every record has its own logical id and secret (an
 * orphan list refuses two rows of one id), so no other record's needles reach
 * it. The stored shapes:
 * - `minted`: the in-memory record a rollback mints from this deploy's
 *   resolution (plaintext everywhere, echoed as an attribute and by the
 *   readback under a key the template lacks);
 * - `current`: what this binary's deploy save wrote for a minted record;
 * - `older`: what an older binary left, for a reference form the reference in
 *   `properties` and the plaintext in the readback and the attribute (#7167),
 *   for a `NoEcho` form the plaintext at its position and no `noEchoLeaves`
 *   (pre-v11, #7191);
 * - `plain`: a pre-#2934 record, the plaintext everywhere.
 *
 * Writers, and what each must leave:
 * 1. `deploy-save` (`redactStateForPersist`, a changed deploy): `minted` and
 *    `older` under `R` (this deploy resolved it), `current` under `G`. Clean.
 * 2. `no-change-save`: the NO_CHANGE path's gate
 *    (`carriedRecordsHoldNoEchoPlaintext`) and, when anything triggers it, its
 *    save (`redactStateForPersist` with nothing resolved): `current` under
 *    both ids, and the `older` `NoEcho` record under `R`, which must trigger
 *    the save. Clean, and the state it writes triggers no further save.
 * 3. `scrub` (`scrubStack`, the real command over a mocked backend): `plain`,
 *    `older` and `current` under `R`, `older` and `current` under `G`. Clean,
 *    except an `older` `NoEcho` record under `G`: no evidence positions it
 *    (#7193), so it must be REPORTED (`unverifiableNoEchoRecords`, and its
 *    per-record warning), never counted clean. A record under `R` is never
 *    reported, nor is a `current` one under `G`: this cdkd's save writes its
 *    `noEchoLeaves`, empty where it found no position (#7224). Only an
 *    `older` reference-form record under `G` may be reported though clean:
 *    nothing tells it from a pre-v11 record.
 *
 * Not claimed, each a stated limit rather than a case:
 * - a `plain` record under `G` through `cdkd scrub`: nothing in the run knows
 *   its plaintext (`stack-rewrite.ts`, "a record whose logical id is gone from
 *   the template AND whose bag holds plaintext matches neither source");
 * - an `older` reference-form record through the NO_CHANGE save: that path
 *   resolves nothing, so it holds no needle for the attribute or readback
 *   copy; `cdkd scrub` is the repair for state an older binary wrote, and a
 *   changed deploy cleans it (writer 1);
 * - an `older` or `plain` record under `G` through a deploy save, for the same
 *   reason; `cdkd scrub` covers or reports it (writer 3);
 * - the #7151 sub-floor design limit: a `subfloor` record seeds no copy;
 * - `cdkd scrub --mask-unpositioned`, which masks a reported record whole
 *   (`scrub-mask-unpositioned-7194.test.ts`).
 *
 * Sampling rule, to keep the file near 10 s: each writer takes every
 * {@link STRIDES}-th case of each shape (a case's first), in the generator's order (sorted by
 * type and path): every 4th for the deploy saves (the whole population costs
 * ~10 s each), every 40th for `cdkd scrub`, which runs the whole command once
 * per case and form. Each writer's sample has a floor, overall and per shape.
 * The live records' arms are claimed over the whole population by the #7061
 * and #7151 files; what these records add is the container arms around the
 * same walk.
 */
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
/** The `ssm-secure` value each `GetParameter` returns, by name. */
const ssmValues = new Map<string, string>();
const ssmSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: { send: ssmSend },
  }),
}));

import { scrubStack } from '../../../src/cli/commands/scrub.js';

/**
 * Every `StackState` field other than `resources` that persists a
 * `ResourceState`: a list of entries carrying one under `state`, or a map of
 * them.
 */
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

/** How a record is placed in each container. A container the type adds and this map lacks fails the type check. */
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
/** Every this many cases of each shape a writer runs (header). */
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

/** Three characters no other text of a record holds (no type, path or id spells `~`), distinct within a state. */
function subfloorValue(n: number): string {
  const letters = 'bcdfghjkmnpqrstvwxz';
  return `~${letters[n % letters.length]}${letters[Math.floor(n / letters.length) % letters.length]}`;
}

/** The template declaring `logicalId` as the case's type, with the `NoEcho` parameter. */
function templateOf(c: Case, logicalId: string, source: Record<string, unknown>): CloudFormationTemplate {
  return {
    Parameters: { SecretParam: { Type: 'String', NoEcho: true } },
    Resources: { [logicalId]: { Type: c.type, Properties: source } },
  } as unknown as CloudFormationTemplate;
}

/** The case's template bag under `logicalId`, resolved by the real resolver into a fresh pass bag. */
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

/** The echo of the case's value: its leaf, or nothing for a `subfloor` form (#7151 header). */
function echoOf(c: Case, s: Seeded, form: Form): unknown {
  return form === 'subfloor' ? undefined : at(s.resolved, c.path);
}

type Stored = 'minted' | 'current' | 'older' | 'plain';

/** The record a provider call leaves in memory, as {@link Stored} `minted`. */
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

/** The deploy engine after a deploy resolved `seeds` (none: it resolved nothing), under `template`. */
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

/** The record a deploy save of this binary writes for a minted one under its own template. */
function currentRecord(c: Case, s: Seeded, form: Form, physicalId: string): ResourceState {
  const minted = mintedRecord(c, s, form, physicalId);
  const out = redacted(engineFor([s], c.type, s.template), stateOf({}, [{ kind: 'orphans', logicalId: s.logicalId, record: minted }]));
  return out.orphans![0]!.state;
}

/** What an older binary left (header). */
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

/** The placements a writer meets (header): stored shape, under the live id or a gone one, and the verdict owed. */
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
  /** The seed of each logical id today's template declares, with its live record. */
  readonly live: readonly Seeded[];
  readonly template: CloudFormationTemplate;
  readonly rows: readonly Row[];
}

/**
 * One state per case and form: each row under its own logical id and secret
 * (an orphan list refuses two rows of one id), `R<n>` declared by today's
 * template beside its live record, `G<n>` not.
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

/** The live record of an `R<n>`: in memory for a changed deploy, as persisted otherwise. */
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
      // The NO_CHANGE path resolves no record (`deploy-flow/no-change.ts`).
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
        // The per-record warning names the record (`unverifiableNoEchoRecordWarning`).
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

/** The written copy of each row: the entry of its container holding its physical id (each row's is unique). */
function writtenRows(state: StackState, rows: readonly Row[]): Array<ResourceState | undefined> {
  return rows.map((row) => {
    const container = (state as unknown as Record<string, Array<{ state?: ResourceState }> | undefined>)[row.kind];
    return container?.find((entry) => entry.state?.physicalId === row.record.physicalId)?.state;
  });
}

interface Failure {
  readonly detail: string;
}

/** Every problem `writer` shows for the case and form. */
async function problemsFor(
  writer: Writer,
  c: Case,
  index: number,
  form: Form
): Promise<{ problems: string[]; rows: readonly Row[]; saved: boolean }> {
  const sc = await scenarioOf(writer, c, index, form);
  const problems: string[] = [];
  // The input holds what it claims: every stored shape but `current` carries the plaintext.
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
  // Anywhere else in the written state: every plaintext owed clean, with the reported records left out.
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
      // A record today's template positions is never unverifiable, nor is one
      // this cdkd wrote (`current`: it carries `noEchoLeaves`, empty where it
      // found no position, #7224). Only an `older` reference-form record under
      // `G` may be reported though clean: nothing tells it from a pre-v11 one.
      if ((row.logicalId.startsWith('R') || row.stored === 'current') && ids.has(row.logicalId)) {
        problems.push(`${label}: reported unverifiable`);
      }
    }
  }
  return { problems: [...new Set(problems)], rows: sc.rows, saved: out.saved };
}

/** The cases a writer runs: every {@link STRIDES}-th case of each case's first shape (header). */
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
 * Every failure of `writer` over its sample, and the records it placed, per
 * container and verdict, counted only from runs that WROTE: a run that saved
 * nothing returns its input, whose clean rows prove nothing.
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
    // The derivation sees a container it was not told about.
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
      // Rows per container and case, every form.
      for (const form of FORMS) {
        expect(placementsOf(writer, form).length).toBeGreaterThanOrEqual(writer === 'no-change-save' ? 2 : 3);
      }
    }
  });

  /** Records placed per container and verdict, over the writer's whole sample: the test sees its input. */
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
    // Every container the state type names takes part in every writer.
    for (const kind of KINDS) expect(placed.get(`${kind} clean`) ?? 0, kind).toBeGreaterThan(0);
  });
});
