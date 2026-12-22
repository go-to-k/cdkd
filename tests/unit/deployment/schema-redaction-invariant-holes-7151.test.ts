import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  markSameGenerationBag,
  redactForState,
  scrubResourceRecord,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import { noEchoComparisonForTemplate } from '../../../src/deployment/deploy-engine/noecho.js';
import { redactOperationsForJournal } from '../../../src/deployment/deploy-engine/rollback/adopt-orphans.js';
import { redactRollbackRecord } from '../../../src/deployment/rollback-executor/replay-secrets.js';
import { maskRestoredNoEchoRecord } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { applyScrubNoEcho, planScrubNoEcho, scrubMigrationNeedles } from '../../../src/cli/commands/scrub/noecho.js';
import { positionTwinReferences, withObservedTwinsPositioned } from '../../../src/cli/commands/scrub/twin-references.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { at, casesOf, MAP_KEY, PLACED_MAP_KEY, placed, type Case } from './schema-redaction-cases.js';

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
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

const TYPE_ID = 'R';
type Form =
  | 'whole'
  | 'embedded'
  | 'noecho'
  | 'noecho-embedded'
  | 'subfloor'
  | 'subfloor-embedded'
  | 'twin';
const FORMS: readonly Form[] = ['whole', 'embedded', 'noecho', 'noecho-embedded', 'subfloor', 'subfloor-embedded', 'twin'];
const isNoEcho = (form: Form): boolean => form.startsWith('noecho') || form.startsWith('subfloor');
const isEmbedded = (form: Form): boolean => form.endsWith('embedded');
const TWIN_KEY = 'Twin7151';

interface Seeded {
  readonly plaintext: string;
  readonly template: CloudFormationTemplate;
  readonly source: Record<string, unknown>;
  readonly resolved: Record<string, unknown>;
  readonly secrets: RecordedSecretValues;
  readonly parameters: Record<string, string>;
}

async function seeded(c: Case, index: number, form: Form): Promise<Seeded> {
  // The sub-floor value is three characters that must not occur in any other text the record
  // holds.
  const plaintext = form.startsWith('subfloor') ? 'q7Z' : `inv7151-pl4intext-${index}-${form}`;
  const name = `/inv7151/${index}/${form}`;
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
  const template = {
    Parameters: { SecretParam: { Type: 'String', NoEcho: true } },
    Resources: { [TYPE_ID]: { Type: c.type, Properties: source } },
  } as unknown as CloudFormationTemplate;
  const secrets: RecordedSecretValues = new Map();
  const parameters = { SecretParam: plaintext };
  const context = { template, resources: {}, parameters, recordedSecretValues: secrets } as unknown as ResolverContext;
  const resolved = (await new IntrinsicFunctionResolver().resolve(source, context)) as Record<string, unknown>;
  return { plaintext, template, source, resolved, secrets, parameters };
}

/** `subfloor` seeds no off-position copies: a value that short is masked by position only. */
function inMemoryRecord(c: Case, s: Seeded, form: Form, echo = true): ResourceState {
  const value = at(s.resolved, c.path);
  const echoes = form !== 'subfloor';
  return {
    physicalId: 'physical-7151',
    resourceType: c.type,
    properties: markWrittenFromDeployedTemplate(markSameGenerationBag({ ...s.resolved })),
    attributes: echoes ? { Echo: value } : {},
    observedProperties: markSameGenerationBag({ ...s.resolved, ...(echo && echoes && { ReadbackOnly7061: value }) }),
  };
}

function engineFor(s: Seeded | undefined, type: string): DeployEngine {
  const engine = new DeployEngine({} as never, {} as never, {} as never, {} as never, {} as never, { dryRun: false }, 'us-east-1');
  if (s !== undefined) {
    engine.secretsRun.perResourceTemplateProps.set(TYPE_ID, s.source);
    engine.secretsRun.perResourceResolvedType.set(TYPE_ID, type);
    engine.secretsRun.perResourceSecrets.set(TYPE_ID, s.secrets);
    engine.noEchoRun.constructPathTemplate = s.template;
  }
  return engine;
}

function persisted(engine: DeployEngine, record: ResourceState): ResourceState {
  const state: StackState = {
    version: 10,
    stackName: 's',
    region: 'us-east-1',
    resources: { [TYPE_ID]: record },
    outputs: {},
    lastModified: 0,
  };
  return (engine as unknown as { redactStateForPersist(s: StackState): StackState }).redactStateForPersist(state)
    .resources[TYPE_ID]!;
}

function plansNoChange(c: Case, s: Seeded, form: Form, current: Record<string, unknown>): boolean {
  if (!isNoEcho(form)) return JSON.stringify(s.source) === JSON.stringify(current);
  const compare = noEchoComparisonForTemplate(s.template, undefined, s.parameters, {});
  const sides = compare?.({
    logicalId: TYPE_ID,
    resourceType: c.type,
    templateProperties: s.source,
    desired: s.resolved,
    current,
  }) ?? { desired: s.resolved, current };
  return JSON.stringify(sides.desired) === JSON.stringify(sides.current);
}

const ECHO_KEY = 'ReadbackOnly7061';

function problemsOf(record: unknown, s: Seeded): string[] {
  if (!JSON.stringify(record).includes(s.plaintext)) return [];
  const withoutEcho = JSON.stringify(record, (key, value: unknown) => (key === ECHO_KEY ? undefined : value));
  return [withoutEcho.includes(s.plaintext) ? 'plaintext persisted' : 'plaintext persisted only in the readback echo'];
}

type Writer = 'deploy-persist' | 'unchanged-persist' | 'scrub' | 'journal' | 'rollback-restore';
const WRITERS: readonly Writer[] = ['deploy-persist', 'unchanged-persist', 'scrub', 'journal', 'rollback-restore'];

/**
 * Each writer mirrors its call site's redaction steps (e.g. scrub's stack-rewrite.ts,
 * replay-failed.ts); keep in sync.
 */
async function written(
  writer: Writer,
  c: Case,
  s: Seeded,
  form: Form,
  echo = true
): Promise<{ record: unknown; properties?: Record<string, unknown> }> {
  const memory = inMemoryRecord(c, s, form, echo);
  const persistedRecord = (): ResourceState => persisted(engineFor(s, c.type), inMemoryRecord(c, s, form, echo));
  switch (writer) {
    case 'deploy-persist': {
      const out = persisted(engineFor(s, c.type), memory);
      return { record: out, properties: out.properties };
    }
    case 'unchanged-persist': {
      const first = persistedRecord();
      const engine = engineFor(undefined, c.type);
      engine.noEchoRun.constructPathTemplate = s.template;
      const out = persisted(engine, { ...first, observedProperties: memory.observedProperties });
      return { record: out, properties: out.properties };
    }
    case 'scrub': {
      const templateProps = new Map([[TYPE_ID, s.source]]);
      const plan = planScrubNoEcho(
        { version: 10, stackName: 's', region: 'us-east-1', resources: { [TYPE_ID]: memory }, outputs: {}, lastModified: 0 },
        s.template,
        templateProps,
        {}
      ).byLogicalId.get(TYPE_ID);
      const positioned = {
        ...memory,
        properties: positionTwinReferences(
          memory.properties,
          redactForState(memory.properties, {
            provenance: 'template-sourced',
            secrets: s.secrets,
            source: s.source,
            generation: 'unproven',
          }),
          s.source,
          s.secrets
        ) as Record<string, unknown>,
      };
      const walked = withObservedTwinsPositioned(
        scrubResourceRecord(positioned, s.secrets, undefined, 'state-cross-generation', {
          properties: 'unproven',
          observed: 'unproven',
          propertiesPositioned: true,
        }),
        memory,
        positioned.properties,
        s.secrets
      );
      const needles = scrubMigrationNeedles(plan, new Set());
      const migrated =
        needles === undefined
          ? walked
          : scrubResourceRecord(walked, needles, undefined, 'state-cross-generation', {
              properties: 'unproven',
              observed: 'unproven',
            });
      const out = applyScrubNoEcho(migrated, memory, plan);
      return { record: out, properties: out.properties };
    }
    case 'journal': {
      const [op] = redactOperationsForJournal(engineFor(s, c.type).rollbackDeps(), [
        {
          logicalId: TYPE_ID,
          resourceType: c.type,
          changeType: 'UPDATE',
          properties: markSameGenerationBag({ ...s.resolved }),
          previousState: persistedRecord(),
        } as never,
      ]);
      return { record: op };
    }
    case 'rollback-restore': {
      const baseline = persistedRecord();
      const provider = { readCurrentState: () => Promise.resolve({ ...memory.observedProperties }) };
      const refreshed = await withRefreshedObservedBaseline(
        { ...memory, observedProperties: baseline.observedProperties },
        {
          provider: provider as never,
          op: { logicalId: TYPE_ID, resourceType: c.type },
          desiredProps: s.resolved,
          restored: baseline,
          stateResources: { [TYPE_ID]: baseline },
          secrets: s.secrets,
          noEcho: { substituted: [] },
          mask: (text) => text,
          logger: { debug: () => undefined },
          inScope: (fn) => fn(),
          capture: true,
          publicTokens: new Set(),
        }
      );
      const out = maskRestoredNoEchoRecord(
        redactRollbackRecord(refreshed, s.secrets, new Set<string>(), baseline.properties, baseline.attributes),
        baseline
      );
      return { record: out, properties: out.properties };
    }
  }
}

type GapShape = 'list' | 'any';
const PATH_SHAPES: Readonly<Record<GapShape, (path: readonly string[]) => boolean>> = {
  list: (path) => path.includes('*'),
  any: () => true,
};

const GAPS: Readonly<Record<string, { readonly issue: string; readonly shape: GapShape }>> = {};

interface Failure {
  readonly gap: string;
  readonly path: readonly string[];
  readonly detail: string;
}

function absorbed(f: Failure, gaps: typeof GAPS = GAPS): boolean {
  const gap = Object.hasOwn(gaps, f.gap) ? gaps[f.gap] : undefined;
  return gap !== undefined && PATH_SHAPES[gap.shape](f.path);
}

async function failuresOf(
  writer: Writer,
  cases: readonly Case[],
  echo: boolean,
  forms: readonly Form[] = FORMS
): Promise<Failure[]> {
  const failures: Failure[] = [];
  for (const [index, c] of cases.entries()) {
    for (const form of forms) {
      const s = await seeded(c, index, form);
      const { record, properties } = await written(writer, c, s, form, echo);
      const problems = problemsOf(record, s);
      if (properties !== undefined && !plansNoChange(c, s, form, properties)) problems.push('an unchanged redeploy plans a change');
      for (const problem of problems) {
        failures.push({ gap: `${writer} ${form} ${problem}`, path: c.path, detail: `${c.type} ${c.path.join('/')} ${form}: ${problem}` });
      }
    }
  }
  return failures;
}

describe('schema redaction invariant: the #7061 holes (go-to-k/cdkd#7151)', { timeout: CONTENDED_CASE_TIMEOUT_MS * 4 }, () => {
  const cases = casesOf();
  beforeEach(() => {
    ssmSend.mockReset();
    ssmSend.mockImplementation((command: { input: { Name: string } }) =>
      Promise.resolve({ Parameter: { Value: ssmValues.get(command.input.Name), Type: 'SecureString' } })
    );
  });

  it.each(WRITERS)('%s: no case and form persists the plaintext or plans a change', async (writer) => {
    const failures = await failuresOf(writer, cases, true);
    expect(failures.filter((f) => !absorbed(f)).map((f) => f.detail).slice(0, 20)).toEqual([]);
    const seen = new Set(failures.map((f) => f.gap));
    expect(Object.keys(GAPS).filter((gap) => gap.startsWith(`${writer} `) && !seen.has(gap))).toEqual([]);
  });

  it.each(WRITERS)('%s: without the readback echo under a key the template lacks, every case holds', async (writer) => {
    const failures = await failuresOf(writer, cases, false);
    expect(failures.map((f) => f.detail).slice(0, 20)).toEqual([]);
  });

  it('probe: a gap absorbs only its key, on a path of its shape, and a plaintext only under the echo key', () => {
    const listGap = 'scrub twin an unchanged redeploy plans a change';
    const probeGaps: typeof GAPS = { [listGap]: { issue: 'probe', shape: 'list' } };
    expect(absorbed({ gap: listGap, path: ['Users', '*', 'Password'], detail: '' }, probeGaps)).toBe(true);
    expect(absorbed({ gap: listGap, path: ['Password'], detail: '' }, probeGaps)).toBe(false);
    expect(absorbed({ gap: listGap, path: ['Env', MAP_KEY], detail: '' }, probeGaps)).toBe(false);
    expect(absorbed({ gap: listGap, path: ['Users', '*', 'Password'], detail: '' })).toBe(false);
    const s = { plaintext: 'pl-7151' } as Seeded;
    expect(problemsOf({ observedProperties: { [ECHO_KEY]: 'pl-7151' } }, s)).toEqual(['plaintext persisted only in the readback echo']);
    expect(problemsOf({ observedProperties: { [ECHO_KEY]: 'pl-7151', A: 'pl-7151' } }, s)).toEqual(['plaintext persisted']);
    expect(Object.keys(GAPS).some((gap) => gap.endsWith(' plaintext persisted'))).toBe(false);
  });

  it('a map KEY spelling a reference stays the template text, and its value is never fetched (item 5)', async () => {
    const maps = cases.filter((c) => c.shapes.includes('map-value'));
    expect(maps.length).toBeGreaterThanOrEqual(400);
    for (const [index, c] of maps.entries()) {
      const name = `/inv7151-key/${index}`;
      ssmValues.set(name, `inv7151-key-plaintext-${index}`);
      const keyReference = `{{resolve:ssm-secure:${name}}}`;
      const mapPath = c.path.slice(0, c.path.lastIndexOf(MAP_KEY));
      const source = placed(mapPath, { [keyReference]: 'plain-value-7151' });
      const secrets: RecordedSecretValues = new Map();
      const context = { template: { Resources: {} }, resources: {}, parameters: {}, recordedSecretValues: secrets } as unknown as ResolverContext;
      const resolved = (await new IntrinsicFunctionResolver().resolve(source, context)) as Record<string, unknown>;
      expect(at(resolved, mapPath)).toEqual({ [keyReference]: 'plain-value-7151' });
      expect(secrets.size).toBe(0);
    }
    expect(ssmSend).not.toHaveBeenCalled();
    expect(Object.keys(at(placed(maps[0]!.path, 'v'), maps[0]!.path.slice(0, maps[0]!.path.lastIndexOf(MAP_KEY))) as object)).toEqual(['PlainKey7151', PLACED_MAP_KEY]);
  });

  it('probe: a persist that skips the NoEcho arm fails on every NoEcho form under the needle floor', async () => {
    const sample = cases.slice(0, 10);
    for (const [index, c] of sample.entries()) {
      const s = await seeded(c, index, 'subfloor');
      const scrubbedOnly = scrubResourceRecord(inMemoryRecord(c, s, 'subfloor'), s.secrets, s.source, undefined, {
        properties: 'same-generation',
        observed: 'same-generation',
      });
      expect(problemsOf(scrubbedOnly, s)).toEqual(['plaintext persisted']);
      expect(problemsOf((await written('deploy-persist', c, s, 'subfloor')).record, s)).toEqual([]);
    }
  });
});
