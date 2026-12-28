/**
 * go-to-k/cdkd#7353: a state-sourced `observedProperties` writer value-scanned
 * a readback list that no longer paired with `properties` (AWS added `upgrade`
 * beside the declared `postgresql`), so the generated username `postgres`
 * turned the literal into `{{resolve:...}}ql`; drift then marked the position
 * secret-bearing, printed `***` for it and `--accept` refused it.
 *
 * The invariant, generated over secret values x literal spellings x shapes and
 * driven through EACH writer's own entry point: a readback string EQUAL to a
 * plain literal the record's `properties` holds at that path is written as is;
 * a readback string the record does not hold stays re-spelled; the position
 * whose `properties` hold the token stays the token (and stays marked); a mask
 * is never undone.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>();
  return {
    ...actual,
    // Every token of the leaf answered from the test's table, recorded into the
    // pass map as the real resolver records it.
    resolveDynamicReferences: vi.fn(
      async (_resolver: unknown, leaf: string, ctx: { recordedSecretValues?: Map<string, string> }) => {
        let out = leaf;
        for (const [token, plaintext] of plaintextOf) {
          if (!out.includes(token)) continue;
          ctx.recordedSecretValues?.set(plaintext, token);
          out = out.split(token).join(plaintext);
        }
        return out;
      }
    ),
  };
});

import {
  keepRecordedLiteralLeaves,
  recordResolvedPair,
  scrubResourceRecord,
  SECRET_MASK,
} from '../../../src/deployment/secret-redaction.js';
import { recaptureMaskedBaseline } from '../../../src/deployment/masked-baseline-recapture.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import {
  resolveStateSecretExpressions,
  type DriftSecretResolvers,
} from '../../../src/cli/commands/drift/secret-resolution.js';
import { redactDriftChanges } from '../../../src/cli/commands/drift/redaction.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const plaintextOf = new Map<string, string>();

const ref = (key: string): string =>
  `{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:123456789012:secret:Db-AbCdEf:SecretString:${key}::}}`;
const USERNAME = ref('username');

const SECRETS = ['postgres', 'admin', 'dbuser01'];

/** Literal spellings containing (or equal to) `secret`. */
const literalsFor = (secret: string): string[] => [`${secret}ql`, `x-${secret}`, secret];

/**
 * Where the literal sits: what `properties` declares there, what AWS reads
 * back, and where the literal lands in the readback.
 */
interface Shape {
  name: string;
  key: string;
  declared: (literal: string) => unknown;
  readback: (literal: string) => unknown;
}
const SHAPES: Shape[] = [
  { name: 'scalar', key: 'Engine', declared: (l) => l, readback: (l) => l },
  {
    name: 'list with an extra element',
    key: 'EnableCloudwatchLogsExports',
    declared: (l) => [l],
    readback: (l) => [l, 'upgrade'],
  },
  {
    name: 'reordered list',
    key: 'Exports',
    declared: (l) => [l, 'audit'],
    readback: (l) => ['audit', l],
  },
  {
    name: 'list of objects with an extra element',
    key: 'Items',
    declared: (l) => [{ Name: l }],
    readback: (l) => [{ Name: l }, { Name: 'other' }],
  },
];

interface Case {
  title: string;
  secret: string;
  literal: string;
  shape: Shape;
  properties: Record<string, unknown>;
  readback: Record<string, unknown>;
}

function* cases(): Generator<Case> {
  for (const secret of SECRETS) {
    for (const literal of literalsFor(secret)) {
      for (const shape of SHAPES) {
        yield {
          title: `${JSON.stringify(literal)} as a ${shape.name}, secret ${JSON.stringify(secret)}`,
          secret,
          literal,
          shape,
          properties: { MasterUsername: USERNAME, [shape.key]: shape.declared(literal) },
          readback: {
            MasterUsername: secret,
            [shape.key]: shape.readback(literal),
            // A readback string the record does not hold.
            OptionGroupName: `default:${secret}-16`,
          },
        };
      }
    }
  }
}
const ALL = [...cases()];

/** The written observed bag keeps the literal and redacts everything else. */
function expectInvariant(c: Case, observed: Record<string, unknown> | undefined): void {
  expect(observed).toBeDefined();
  expect(observed![c.shape.key]).toEqual(c.shape.readback(c.literal));
  expect(observed!['MasterUsername']).toBe(USERNAME);
  expect(observed!['OptionGroupName']).toBe(`default:${USERNAME}-16`);
}

function recordOf(c: Case, extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'db-1',
    resourceType: 'AWS::RDS::DBInstance',
    properties: c.properties,
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

function stackOf(resources: Record<string, ResourceState>): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'App',
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  };
}

const silentLogger = (): never =>
  ({ debug() {}, info() {}, warn() {}, error() {}, child: () => silentLogger() }) as never;

/** `cdkd state refresh-observed` over one record, returning what it saved. */
async function refreshObserved(
  record: ResourceState,
  readback: Record<string, unknown>
): Promise<ResourceState> {
  let saved: StackState | undefined;
  const stateBackend = {
    getState: async () => ({ state: stackOf({ Db: record }), etag: 'e1' }),
    saveState: async (_s: string, _r: string, state: StackState) => {
      saved = JSON.parse(JSON.stringify(state)) as StackState;
      return 'e2';
    },
    listStacks: async () => [],
  };
  const lockManager = { acquireLock: async () => true, releaseLock: async () => undefined };
  const provider = { readCurrentState: async () => JSON.parse(JSON.stringify(readback)) };
  const registry = {
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
  };
  const counts = await refreshObservedForStack(
    'App',
    'us-east-1',
    stateBackend as never,
    lockManager as never,
    registry as never,
    { dryRun: false, logger: silentLogger() }
  );
  expect(counts.refreshed).toBe(1);
  return saved!.resources['Db']!;
}

/** `cdkd import`'s observed capture over one record. */
async function importCapture(
  record: ResourceState,
  readback: Record<string, unknown>
): Promise<ResourceState> {
  const state = stackOf({ Db: record });
  const provider = { readCurrentState: async () => JSON.parse(JSON.stringify(readback)) };
  const registry = { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) };
  await captureObservedForImportedResources(
    state,
    registry as never,
    silentLogger(),
    new ObservedBaselineRefusals(new Set<string>()),
    new Set(['Db']),
    'reconcile-with-aws'
  );
  return state.resources['Db']!;
}

const resolvers = { primary: {}, forRegion: () => ({}) } as unknown as DriftSecretResolvers;

/** Drift detection's secret-path marking over `bag`, for `record`. */
async function markedPaths(
  bag: Record<string, unknown>,
  record: ResourceState,
  secret: string
): Promise<{
  paths: Set<string>;
  observedPaths: Set<string>;
  secrets: Map<string, string>;
  resolved: Record<string, unknown>;
}> {
  plaintextOf.clear();
  plaintextOf.set(USERNAME, secret);
  const secrets = new Map<string, string>();
  const options = (secretPaths: Set<string>) =>
    ({
      secretPaths,
      logicalId: 'Db',
      consumerRegion: 'us-east-1',
      producerRegions: { regions: [], complete: true },
      record,
    }) as Parameters<typeof resolveStateSecretExpressions>[3];
  // The baseline's own pass first, as `compareDriftReadback` runs it, then
  // the record's `properties` into the same map and path set.
  const observedPaths = new Set<string>();
  const resolved = await resolveStateSecretExpressions(bag, resolvers, secrets, options(observedPaths));
  const paths = new Set(observedPaths);
  await resolveStateSecretExpressions(record.properties, resolvers, secrets, options(paths));
  return { paths, observedPaths, secrets, resolved };
}

describe('state-sourced observed writers keep a recorded literal (go-to-k/cdkd#7353)', () => {
  describe('cdkd state refresh-observed', () => {
    for (const c of ALL) {
      it(c.title, async () => {
        // Without a baseline a declared list AWS added to or reordered keeps the declared value
        // (#9580), so those shapes refresh a record whose earlier baseline already held AWS's list.
        const baseline =
          c.shape.name === 'scalar'
            ? {}
            : {
                observedProperties: {
                  MasterUsername: USERNAME,
                  [c.shape.key]: c.shape.readback(c.literal),
                  OptionGroupName: `default:${USERNAME}-16`,
                },
              };
        const out = await refreshObserved(recordOf(c, baseline), c.readback);
        expectInvariant(c, out.observedProperties);
      });
    }

    it('rewrites an observed leaf an earlier run re-spelled as the literal', async () => {
      const c = ALL[0]!;
      const record = recordOf(ALL.find((x) => x.shape.key === 'EnableCloudwatchLogsExports')!, {
        observedProperties: {
          MasterUsername: USERNAME,
          EnableCloudwatchLogsExports: [`${USERNAME}ql`, 'upgrade'],
        },
      });
      const out = await refreshObserved(record, {
        MasterUsername: 'postgres',
        EnableCloudwatchLogsExports: ['postgresql', 'upgrade'],
      });
      expect(c.secret).toBe('postgres');
      expect(out.observedProperties?.['EnableCloudwatchLogsExports']).toEqual([
        'postgresql',
        'upgrade',
      ]);
    });

    it('never undoes a mask over a recorded literal', async () => {
      // `properties` holds `***` beside the literal: the record's masked
      // coordinate masks the readback list, whatever the literal is.
      const record: ResourceState = {
        physicalId: 'db-1',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { MasterUsername: USERNAME, Exports: ['postgresql', SECRET_MASK] },
        attributes: {},
        dependencies: [],
      };
      const out = await refreshObserved(record, {
        MasterUsername: 'postgres',
        Exports: ['postgresql', 'postgresql'],
      });
      expect(JSON.stringify(out.observedProperties?.['Exports'])).toContain(SECRET_MASK);
    });
  });

  describe('cdkd import observed capture', () => {
    for (const c of ALL) {
      it(c.title, async () => {
        const out = await importCapture(recordOf(c), c.readback);
        expectInvariant(c, out.observedProperties);
      });
    }
  });

  describe('scrubResourceRecord (deploy persist, scrub, rollback replay)', () => {
    for (const c of ALL) {
      it(`${c.title}: the deploy's capture of an unchanged resource (empty map, claimed readback)`, () => {
        const out = scrubResourceRecord(
          { properties: c.properties, observedProperties: c.readback },
          new Map(),
          undefined,
          undefined,
          { observed: 'same-generation' }
        );
        expectInvariant(c, out.observedProperties);
      });

      it(`${c.title}: a populated map over positioned properties (cdkd scrub's record walk, rollback replay)`, () => {
        const out = scrubResourceRecord(
          { properties: c.properties, observedProperties: c.readback },
          new Map([[c.secret, USERNAME]]),
          undefined,
          'state-cross-generation',
          { properties: 'unproven', observed: 'unproven', propertiesPositioned: true }
        );
        expectInvariant(c, out.observedProperties);
      });
    }

    it('never undoes a mask the map puts over a recorded literal', () => {
      // A mask-only needle equal to the declared literal masks the leaf whole.
      const out = scrubResourceRecord(
        {
          properties: { Exports: ['postgresql'] },
          observedProperties: { Exports: ['postgresql', 'upgrade'] },
        },
        new Map([['postgresql', SECRET_MASK]]),
        undefined,
        undefined,
        { propertiesPositioned: true }
      );
      expect(out.observedProperties?.['Exports']).toEqual([SECRET_MASK, 'upgrade']);
    });
  });

  describe('masked-baseline recapture', () => {
    // The #3595 anchor shape: two bare references behind an identical `-p`,
    // which the empty-map walk cannot tell apart and masks.
    const ALPHA = '{{resolve:secretsmanager:s:SecretString:ambigAlpha}}';
    const BRAVO = '{{resolve:secretsmanager:s:SecretString:ambigBravo}}';
    const withAnchor = (c: Case) => ({
      properties: { ...c.properties, EntryPoint: ['-p', ALPHA, '-p', BRAVO] },
      readback: { ...c.readback, EntryPoint: ['-p', 'alpha-plaintext-742', '-p', 'bravo-plaintext-743'] },
    });
    const previousOf = (c: Case): Record<string, unknown> => ({
      MasterUsername: USERNAME,
      [c.shape.key]: c.shape.readback(c.literal),
      OptionGroupName: `default:${USERNAME}-16`,
      EntryPoint: ['-p', SECRET_MASK, '-p', SECRET_MASK],
    });
    const secretsOf = (c: Case) =>
      new Map([
        [c.secret, USERNAME],
        ['alpha-plaintext-742', ALPHA],
        ['bravo-plaintext-743', BRAVO],
      ]);

    for (const c of ALL) {
      it(c.title, () => {
        const { properties, readback } = withAnchor(c);
        const out = recaptureMaskedBaseline({
          previous: previousOf(c),
          readback,
          properties,
          secrets: secretsOf(c),
        });
        expect(out?.['EntryPoint']).toEqual(['-p', ALPHA, '-p', BRAVO]);
        expectInvariant(c, out);
      });
    }

    it('still reproduces a baseline an earlier binary re-spelled', () => {
      const c = ALL.find((x) => x.literal === 'postgresql' && x.shape.key === 'EnableCloudwatchLogsExports')!;
      const { properties, readback } = withAnchor(c);
      const previous = { ...previousOf(c), EnableCloudwatchLogsExports: [`${USERNAME}ql`, 'upgrade'] };
      const out = recaptureMaskedBaseline({ previous, readback, properties, secrets: secretsOf(c) });
      expect(out?.['EntryPoint']).toEqual(['-p', ALPHA, '-p', BRAVO]);
      expect(out?.['EnableCloudwatchLogsExports']).toEqual([`${USERNAME}ql`, 'upgrade']);
    });

    it('still reproduces such a baseline beside a masked text of a short secret', () => {
      const c = ALL.find((x) => x.literal === 'postgresql' && x.shape.key === 'EnableCloudwatchLogsExports')!;
      const { properties, readback } = withAnchor(c);
      const PIN = '{{resolve:secretsmanager:s:SecretString:pin}}';
      const options = (value: string) => [
        { OptionName: 'A', Value: value },
        { OptionName: 'B', Value: 'as-is' },
      ];
      const out = recaptureMaskedBaseline({
        previous: {
          ...previousOf(c),
          EnableCloudwatchLogsExports: [`${USERNAME}ql`, 'upgrade'],
          Options: options(SECRET_MASK),
        },
        readback: { ...readback, Options: options('pin=q7Z') },
        properties: { ...properties, Options: options(`pin=${PIN}`) },
        secrets: new Map([...secretsOf(c), ['q7Z', PIN]]),
      });
      expect(out?.['Options']).toEqual(options(`pin=${PIN}`));
    });
  });

  describe('drift detection: secret-path marking', () => {
    for (const c of ALL) {
      it(`${c.title}: a re-spelled observed literal is not marked, the token's position is`, async () => {
        // What an earlier `--accept` / `refresh-observed` stored.
        const respelled = JSON.parse(
          JSON.stringify(c.shape.readback(c.literal)).split(c.secret).join(USERNAME.replaceAll('"', '\\"'))
        ) as unknown;
        const observed = {
          MasterUsername: USERNAME,
          [c.shape.key]: respelled,
          OptionGroupName: `default:${USERNAME}-16`,
        };
        const record = recordOf(c, { observedProperties: observed });
        const { paths, observedPaths, secrets, resolved } = await markedPaths(
          observed,
          record,
          c.secret
        );
        expect(resolved[c.shape.key]).toEqual(c.shape.readback(c.literal));
        expect([...paths].filter((p) => p === c.shape.key || p.startsWith(`${c.shape.key}.`))).toEqual(
          []
        );
        // The baseline's own pass marks the token's position and a readback
        // string the record does not hold; the `properties` pass alone would
        // mark `MasterUsername` too, so these read the baseline's pass.
        expect(observedPaths.has('MasterUsername')).toBe(true);
        expect(observedPaths.has('OptionGroupName')).toBe(true);

        // So the report shows it as written, on both sides, and `--accept` may
        // take it.
        const report = redactDriftChanges(
          [{ path: c.shape.key, stateValue: resolved[c.shape.key], awsValue: c.shape.declared(c.literal) }],
          secrets,
          paths,
          new Set(),
          record.properties
        );
        expect(report.changes[0]!.stateValue).toEqual(c.shape.readback(c.literal));
        expect(report.changes[0]!.awsValue).toEqual(c.shape.declared(c.literal));
        expect(report.maskedPaths.size).toBe(0);
      });
    }

    it('still marks a list position whose properties hold the token beside an equal literal', async () => {
      const properties = { Users: [USERNAME, 'postgres'] };
      const record: ResourceState = {
        physicalId: 'x',
        resourceType: 'AWS::X::Y',
        properties,
        attributes: {},
        dependencies: [],
      };
      const { paths } = await markedPaths(properties, record, 'postgres');
      expect(paths.has('Users.0')).toBe(true);
    });
  });
});

describe("a token's position keeps its token on the write side (go-to-k/cdkd#7353)", () => {
  // The read-side `Users.0` case, written: `properties` hold the token beside a
  // literal EQUAL to its secret, and the readback cannot say which copy is
  // which.
  const properties = { MasterUsername: USERNAME, Users: [USERNAME, 'postgres'] };
  const readback = { MasterUsername: 'postgres', Users: ['postgres', 'postgres', 'new'] };
  const record = (): ResourceState => ({
    physicalId: 'db-1',
    resourceType: 'AWS::RDS::DBInstance',
    properties,
    attributes: {},
    dependencies: [],
  });
  const expectNoPlaintext = (observed: Record<string, unknown> | undefined): void => {
    expect(observed?.['MasterUsername']).toBe(USERNAME);
    expect(JSON.stringify(observed?.['Users'])).not.toContain('"postgres"');
  };

  it('cdkd state refresh-observed', async () => {
    expectNoPlaintext((await refreshObserved(record(), readback)).observedProperties);
  });

  it('cdkd import observed capture', async () => {
    expectNoPlaintext((await importCapture(record(), readback)).observedProperties);
  });

  it('scrubResourceRecord, empty map and claimed readback', () => {
    const out = scrubResourceRecord(
      { properties, observedProperties: readback },
      new Map(),
      undefined,
      undefined,
      { observed: 'same-generation' }
    );
    expectNoPlaintext(out.observedProperties);
  });

  it('scrubResourceRecord, populated map over positioned properties', () => {
    const out = scrubResourceRecord(
      { properties, observedProperties: readback },
      new Map([['postgres', USERNAME]]),
      undefined,
      'state-cross-generation',
      { properties: 'unproven', observed: 'unproven', propertiesPositioned: true }
    );
    expectNoPlaintext(out.observedProperties);
  });

  it('a list spelling the token only inside text: a whole-reference leaf keeps it', async () => {
    // The readback's `postgres` equals the secret, so its whole-reference
    // spelling is never a recorded literal while the list holds a token.
    const embedded = { MasterUsername: USERNAME, Users: [`x-${USERNAME}`, 'postgres'] };
    const out = await refreshObserved(
      { ...record(), properties: embedded },
      { MasterUsername: 'postgres', Users: ['x-postgres', 'postgres', 'postgres'] }
    );
    expectNoPlaintext(out.observedProperties);
  });

  it('an embedded token: a leaf spelled as the recorded token text keeps it', () => {
    const embedded = `pre-${USERNAME}`;
    const out = keepRecordedLiteralLeaves(
      { Users: ['pre-postgres', 'pre-postgres', 'pre-postgres'] },
      { Users: [embedded, embedded, embedded] },
      { Users: [embedded, 'pre-postgres'] }
    );
    expect(out).toEqual({ Users: [embedded, embedded, embedded] });
  });
});

describe('scrubResourceRecord: the template-sourced walk takes no recorded literal (go-to-k/cdkd#7353)', () => {
  it('a sub-floor secret the claimed observed walk positions stays positioned', () => {
    // `properties` keep the plaintext (an unproven claim below the needle
    // floor); the claimed observed walk positions it onto the token. Taking
    // `properties`' copy as a literal would write the plaintext back.
    const expr = '{{resolve:secretsmanager:short:SecretString:k}}';
    const secrets = new Map([['ab1', expr]]);
    recordResolvedPair(secrets, expr, 'ab1');
    const out = scrubResourceRecord(
      { properties: { Url: 'pre-ab1' }, observedProperties: { Url: 'pre-ab1' } },
      secrets,
      { Url: `pre-${expr}` },
      undefined,
      { properties: 'unproven', observed: 'same-generation' }
    );
    expect(out.properties).toEqual({ Url: 'pre-ab1' });
    expect(out.observedProperties).toEqual({ Url: `pre-${expr}` });
  });
});

describe('keepRecordedLiteralLeaves', () => {
  it('returns the redacted bag by identity when nothing is put back', () => {
    const redacted = { A: [`${USERNAME}ql`], B: 'x' };
    expect(keepRecordedLiteralLeaves({ A: ['postgresql'], B: 'x' }, redacted, { A: ['other'] })).toBe(
      redacted
    );
  });

  it('never undoes a mask over a recorded literal', () => {
    expect(
      keepRecordedLiteralLeaves(
        { A: ['postgresql'] },
        { A: [SECRET_MASK] },
        { A: ['postgresql'], User: USERNAME }
      )
    ).toEqual({ A: [SECRET_MASK] });
  });

  it('never undoes a leaf mixing a reference and the mask', () => {
    const mixed = `${USERNAME}-${SECRET_MASK}`;
    expect(
      keepRecordedLiteralLeaves({ A: ['postgresql'] }, { A: [mixed] }, { A: ['postgresql'], User: USERNAME })
    ).toEqual({ A: [mixed] });
  });

  it('returns the redacted bag untouched when properties hold no reference, reading them once', () => {
    // A re-spelling needs a needle, and a needle comes from a token the
    // record's own properties spell: with none, the bag is not walked at all.
    const untouchable = new Proxy(
      {},
      {
        get() {
          throw new Error('the redacted bag was walked');
        },
        ownKeys() {
          throw new Error('the redacted bag was walked');
        },
      }
    );
    let reads = 0;
    const properties = new Proxy(
      { A: ['postgresql'] },
      {
        ownKeys(target) {
          reads++;
          return Reflect.ownKeys(target);
        },
      }
    );
    expect(keepRecordedLiteralLeaves({ A: ['postgresql'] }, untouchable, properties)).toBe(untouchable);
    const first = reads;
    expect(first).toBeGreaterThan(0);
    expect(keepRecordedLiteralLeaves({ A: ['postgresql'] }, untouchable, properties)).toBe(untouchable);
    expect(reads).toBe(first);
  });

  it('pairs a key containing a dot exactly, never a sibling', () => {
    const out = keepRecordedLiteralLeaves(
      { 'a.b': 'postgresql', a: { b: 'postgresql' } },
      { 'a.b': `${USERNAME}ql`, a: { b: `${USERNAME}ql` } },
      { a: { b: 'postgresql' }, User: USERNAME }
    );
    expect(out).toEqual({ 'a.b': `${USERNAME}ql`, a: { b: 'postgresql' } });
  });

  it('reads own keys only', () => {
    const properties = JSON.parse('{"x": 1}') as Record<string, unknown>;
    const redacted = { toString: `${USERNAME}ql` };
    expect(keepRecordedLiteralLeaves({ toString: 'postgresql' }, redacted, properties)).toBe(redacted);
  });
});
