/**
 * go-to-k/cdkd#7264: CloudWatch Logs returns an `AWS::Logs::ResourcePolicy`
 * `PolicyDocument` (a JSON STRING) and an `AWS::Logs::LogGroup`
 * `ResourcePolicyDocument` (an OBJECT) with their multi-value lists in a
 * varying order from read to read. The comparator compares the two sides'
 * canonical copies with the IAM-grammar unordered lists sorted, so a reorder is
 * clean, while a real change (and every other order) is still drift, reported
 * with the ORIGINAL values that `--revert` / `--accept` use.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import {
  canonicalPolicy,
  policiesEqual,
  unorderedPolicyDriftKeys,
} from '../../../src/analyzer/drift-unordered-policy-normalize.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::Logs::ResourcePolicy';
const LG = 'arn:aws:logs:us-east-1:123456789012:log-group:lg:*';
const LG2 = 'arn:aws:logs:us-east-1:123456789012:log-group:lg2:*';

type Statement = Record<string, unknown>;
const doc = (...statements: unknown[]): string =>
  JSON.stringify({ Version: '2012-10-17', Statement: statements });
const stmt = (over: Statement = {}): Statement => ({
  Effect: 'Allow',
  Principal: { Service: ['events.amazonaws.com', 'delivery.logs.amazonaws.com'] },
  Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
  Resource: [LG, LG2],
  ...over,
});

const drift = (state: unknown, aws: unknown, resourceType: string | undefined = TYPE) =>
  calculateResourceDrift(
    { PolicyName: 'p', PolicyDocument: state },
    { PolicyName: 'p', PolicyDocument: aws },
    { resourceType }
  );

describe('string policy list order (#7264)', () => {
  it('reads the issue reorder of Principal.Service as clean', () => {
    const baseline = doc(
      stmt({ Principal: { Service: ['delivery.logs.amazonaws.com', 'events.amazonaws.com'] } })
    );
    expect(drift(baseline, doc(stmt()))).toEqual([]);
    expect(drift(doc(stmt()), baseline)).toEqual([]);
  });

  it('reports an added principal with the ORIGINAL strings on both sides', () => {
    const baseline = doc(stmt());
    const live = doc(
      stmt({
        Principal: {
          Service: ['events.amazonaws.com', 'delivery.logs.amazonaws.com', 'sns.amazonaws.com'],
        },
      })
    );
    const changes = drift(baseline, live);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.path).toBe('PolicyDocument');
    expect(changes[0]!.stateValue).toBe(baseline);
    expect(changes[0]!.awsValue).toBe(live);
  });

  it('keeps statement order strict', () => {
    const a = stmt({ Sid: 'A' });
    const b = stmt({ Sid: 'B', Effect: 'Deny' });
    expect(drift(doc(a, b), doc(b, a))).toHaveLength(1);
  });

  it('does not de-duplicate a list', () => {
    expect(
      drift(doc(stmt({ Action: ['logs:A', 'logs:A'] })), doc(stmt({ Action: ['logs:A'] })))
    ).toHaveLength(1);
  });

  it('leaves a mixed list in order', () => {
    expect(
      drift(doc(stmt({ Resource: [LG, { x: 1 }] })), doc(stmt({ Resource: [{ x: 1 }, LG] })))
    ).toHaveLength(1);
  });

  it('falls back to the string comparison when either side does not parse', () => {
    expect(drift('{not json', '{not json')).toEqual([]);
    expect(drift('{not json', doc(stmt()))).toHaveLength(1);
    expect(drift(doc(stmt()), 'garbage')).toHaveLength(1);
    expect(drift('{a', '{b')).toHaveLength(1);
    expect(policiesEqual('{a', '{b')).toBe(false);
  });

  it('compares a JSON string that is no policy document as a string', () => {
    const a = JSON.stringify({ Action: ['b', 'a'] });
    const b = JSON.stringify({ Action: ['a', 'b'] });
    expect(drift(a, b)).toHaveLength(1);
    expect(canonicalPolicy(a)).toBeUndefined();
  });

  it('compares the reorder strictly for an undeclared type, and with no type', () => {
    const a = doc(stmt());
    const b = doc(stmt({ Action: ['logs:PutLogEvents', 'logs:CreateLogStream'] }));
    expect(drift(a, b, 'AWS::Logs::Destination')).toHaveLength(1);
    expect(
      calculateResourceDrift({ PolicyDocument: a }, { PolicyDocument: b }, {})
    ).toHaveLength(1);
    expect(drift(a, b)).toEqual([]);
  });

  it('treats formatting and key order as no difference', () => {
    const compact = doc(stmt());
    const pretty = JSON.stringify(
      {
        Statement: [
          {
            Resource: [LG2, LG],
            Action: ['logs:PutLogEvents', 'logs:CreateLogStream'],
            Principal: { Service: ['delivery.logs.amazonaws.com', 'events.amazonaws.com'] },
            Effect: 'Allow',
          },
        ],
        Version: '2012-10-17',
      },
      null,
      2
    );
    expect(drift(compact, pretty)).toEqual([]);
  });

  it('keeps an own __proto__ key compared', () => {
    const a = '{"Statement":[{"Effect":"Allow","Action":"x","__proto__":{"a":1}}]}';
    const b = '{"Statement":[{"Effect":"Allow","Action":"x","__proto__":{"a":2}}]}';
    expect(policiesEqual(a, b)).toBe(false);
    expect(policiesEqual(a, a)).toBe(true);
  });

  it('compares a string against an object as before', () => {
    const parsed = JSON.parse(doc(stmt())) as unknown;
    expect(policiesEqual(parsed, doc(stmt()))).toBe(false);
    expect(drift(parsed, doc(stmt()))).toHaveLength(1);
  });

  it('compares a non-object Principal strictly', () => {
    expect(drift(doc(stmt({ Principal: '*' })), doc(stmt({ Principal: { AWS: LG } })))).toHaveLength(
      1
    );
    expect(drift(doc(stmt({ Principal: '*' })), doc(stmt({ Principal: '*' })))).toEqual([]);
    expect(
      drift(doc(stmt({ Principal: '*' })), doc(stmt({ Principal: 'arn:aws:iam::123456789012:root' })))
    ).toHaveLength(1);
    const { Principal: _dropped, ...noPrincipal } = stmt();
    expect(drift(doc(stmt()), doc(noPrincipal))).toHaveLength(1);
  });

  it('compares the document members beside Statement', () => {
    const v = (version: string) =>
      JSON.stringify({ Version: version, Id: 'x', Statement: [stmt()] });
    expect(drift(v('2012-10-17'), v('2008-10-17'))).toHaveLength(1);
    expect(
      drift(v('2012-10-17'), JSON.stringify({ Version: '2012-10-17', Statement: [stmt()] }))
    ).toHaveLength(1);
  });

  it('sorts inside a single-object Statement and inside every statement of a list', () => {
    const single = (s: Statement) => JSON.stringify({ Version: '2012-10-17', Statement: s });
    const flipped = stmt({
      Principal: { Service: ['delivery.logs.amazonaws.com', 'events.amazonaws.com'] },
    });
    expect(drift(single(stmt()), single(flipped))).toEqual([]);
    const first = stmt({ Sid: 'One', Action: 'logs:PutLogEvents' });
    expect(drift(doc(first, stmt()), doc(first, flipped))).toEqual([]);
    expect(drift(doc(stmt(), first), doc(flipped, first))).toEqual([]);
  });

  it('keeps a scalar against a one-element list, and a non-object Condition value, strict', () => {
    expect(
      drift(doc(stmt({ Action: 'logs:PutLogEvents' })), doc(stmt({ Action: ['logs:PutLogEvents'] })))
    ).toHaveLength(1);
    expect(
      drift(doc(stmt({ Condition: { Bool: 'x' } })), doc(stmt({ Condition: { Bool: 'y' } })))
    ).toHaveLength(1);
    expect(drift(doc(stmt(), 'a'), doc(stmt(), 'b'))).toHaveLength(1);
  });

  it('declares only the measured types', () => {
    expect(unorderedPolicyDriftKeys(TYPE)).toEqual(['PolicyDocument']);
    expect(unorderedPolicyDriftKeys('AWS::Logs::LogGroup')).toEqual(['ResourcePolicyDocument']);
    expect(unorderedPolicyDriftKeys('AWS::S3::BucketPolicy')).toEqual([]);
    expect(unorderedPolicyDriftKeys('toString')).toEqual([]);
    expect(unorderedPolicyDriftKeys(undefined)).toEqual([]);
  });
});

/**
 * Generated over every unordered position of the grammar (and one ordered
 * control): each permutation of a three-value list is clean; dropping, adding
 * or replacing a value is drift. A position the canonical form does not sort
 * fails the permutation arm; one it over-sorts fails the control.
 */
describe('generated: every unordered position, every permutation (#7264)', () => {
  const VALUES = ['v-a', 'v-b', 'v-c'];
  const permutations = (xs: string[]): string[][] =>
    xs.length <= 1
      ? [xs]
      : xs.flatMap((x, i) =>
          permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest])
        );
  const positions: Array<[string, (list: string[]) => Statement]> = [
    ['Action', (l) => ({ Effect: 'Allow', Action: l, Resource: '*' })],
    ['NotAction', (l) => ({ Effect: 'Allow', NotAction: l, Resource: '*' })],
    ['Resource', (l) => ({ Effect: 'Allow', Action: 'x', Resource: l })],
    ['NotResource', (l) => ({ Effect: 'Allow', Action: 'x', NotResource: l })],
    ['Principal.Service', (l) => ({ Effect: 'Allow', Action: 'x', Principal: { Service: l } })],
    ['Principal.AWS', (l) => ({ Effect: 'Allow', Action: 'x', Principal: { AWS: l } })],
    ['NotPrincipal.AWS', (l) => ({ Effect: 'Deny', Action: 'x', NotPrincipal: { AWS: l } })],
    [
      'Condition.StringEquals.key',
      (l) => ({ Effect: 'Allow', Action: 'x', Condition: { StringEquals: { 'aws:k': l } } }),
    ],
  ];

  for (const [name, build] of positions) {
    const baseline = doc(build(VALUES));
    it(`${name}: every permutation is clean`, () => {
      for (const p of permutations(VALUES)) expect(drift(baseline, doc(build(p)))).toEqual([]);
    });
    it(`${name}: a dropped, added or replaced value is drift`, () => {
      for (const p of permutations(VALUES)) {
        expect(drift(baseline, doc(build(p.slice(1))))).toHaveLength(1);
        expect(drift(baseline, doc(build([...p, 'v-d'])))).toHaveLength(1);
        expect(drift(baseline, doc(build([...p.slice(1), 'v-z'])))).toHaveLength(1);
      }
    });
  }

  it('control: a list at an ordered position (a custom key) stays ordered', () => {
    const build = (l: string[]) => ({ Effect: 'Allow', Action: 'x', Custom: l });
    expect(drift(doc(build(VALUES)), doc(build([...VALUES].reverse())))).toHaveLength(1);
  });
});

describe('the post-revert re-read compares the policy order-insensitively (#7264)', () => {
  const sent = { PolicyName: 'p', PolicyDocument: doc(stmt()) };
  const reread = (document: string) =>
    sentDiffPaths(
      sent,
      { PolicyName: 'p', PolicyDocument: document },
      ['PolicyDocument'],
      {},
      TYPE,
      sent
    );

  it('reads a reordered live policy as holding what was sent', () => {
    expect(
      reread(
        doc(
          stmt({ Principal: { Service: ['delivery.logs.amazonaws.com', 'events.amazonaws.com'] } })
        )
      )
    ).toEqual([]);
  });

  it('reports a live policy holding a principal the revert did not send', () => {
    expect(
      reread(
        doc(
          stmt({
            Principal: {
              Service: ['events.amazonaws.com', 'delivery.logs.amazonaws.com', 'sns.amazonaws.com'],
            },
          })
        )
      )
    ).toEqual(['PolicyDocument']);
  });
});

describe('cdkd drift on a Logs resource policy (#7264)', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  const recorded = doc(
    stmt({ Principal: { Service: ['delivery.logs.amazonaws.com', 'events.amazonaws.com'] } })
  );
  const compare = async (live: string) => {
    const props = { PolicyName: 'p', PolicyDocument: recorded };
    const outcomes: Array<{
      kind: string;
      changes?: Array<{ path: string; stateValue: unknown; awsValue: unknown }>;
    }> = [];
    await compareDriftReadback({
      region: 'us-east-1',
      resolvePrincipalUniqueId: () => Promise.resolve(undefined),
      outcomes: outcomes as never,
      logger: logger as never,
      secretResolvers: {} as never,
      producerRegions: { regions: [], complete: true },
      stackSecretNames: new Map(),
      resource: {
        resourceType: TYPE,
        physicalId: 'p',
        properties: props,
        observedProperties: props,
        attributes: {},
      } as never,
      logicalId: 'Rp',
      provider: {} as ResourceProvider,
      secrets: new Map(),
      printing: new Map(),
      aws: { PolicyName: 'p', PolicyDocument: live },
    });
    expect(outcomes).toHaveLength(1);
    return outcomes[0]!;
  };
  it('reads the live reorder as clean', async () => {
    expect((await compare(doc(stmt()))).kind).toBe('clean');
  });

  it('reports a removed principal, live string as the AWS value (what --accept records)', async () => {
    const live = doc(stmt({ Principal: { Service: ['events.amazonaws.com'] } }));
    const outcome = await compare(live);
    expect(outcome.kind).toBe('drifted');
    expect(outcome.changes!.map((c) => c.path)).toEqual(['PolicyDocument']);
    expect(outcome.changes![0]!.stateValue).toBe(recorded);
    expect(outcome.changes![0]!.awsValue).toBe(live);
  });
});

/**
 * The object form (`AWS::Logs::LogGroup` `ResourcePolicyDocument`), through
 * the same canonical helper: Cloud Control read the two service principals in
 * either order (the `logs-resource-policy-drift-order` integ).
 */
describe('object-form policy list order (#7264)', () => {
  const GROUP = 'AWS::Logs::LogGroup';
  const policy = (...statements: unknown[]) => ({ Version: '2012-10-17', Statement: statements });
  const group = (document: unknown) => ({ LogGroupName: 'lg', ResourcePolicyDocument: document });
  const groupDrift = (state: unknown, aws: unknown, resourceType: string = GROUP) =>
    calculateResourceDrift(group(state), group(aws), { resourceType, unionWalkObjects: true });
  const flipped = stmt({
    Principal: { Service: ['delivery.logs.amazonaws.com', 'events.amazonaws.com'] },
    Action: ['logs:PutLogEvents', 'logs:CreateLogStream'],
  });

  it('reads the measured reorder as clean on both baselines', () => {
    expect(groupDrift(policy(stmt()), policy(flipped))).toEqual([]);
    expect(
      calculateResourceDrift(group(policy(flipped)), group(policy(stmt())), { resourceType: GROUP })
    ).toEqual([]);
  });

  it('reports an added principal, with the live document as the AWS value', () => {
    const live = policy(
      stmt({
        Principal: {
          Service: ['events.amazonaws.com', 'delivery.logs.amazonaws.com', 'sns.amazonaws.com'],
        },
      })
    );
    const changes = groupDrift(policy(stmt()), live);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.path.startsWith('ResourcePolicyDocument')).toBe(true);
    expect(JSON.stringify(changes[0]!.awsValue)).toContain('sns.amazonaws.com');
    expect(JSON.stringify(changes[0]!.stateValue)).not.toContain('sns.amazonaws.com');
  });

  it('keeps statement order, duplicates and a scalar against a list strict', () => {
    const a = stmt({ Sid: 'A' });
    const b = stmt({ Sid: 'B', Effect: 'Deny' });
    expect(groupDrift(policy(a, b), policy(b, a))).not.toEqual([]);
    expect(
      groupDrift(policy(stmt({ Action: ['x', 'x'] })), policy(stmt({ Action: ['x'] })))
    ).not.toEqual([]);
    expect(groupDrift(policy(stmt({ Action: 'x' })), policy(stmt({ Action: ['x'] })))).not.toEqual(
      []
    );
  });

  it('folds an undefined member as JSON does, and keeps an own __proto__ key compared', () => {
    expect(
      policiesEqual(policy(stmt({ Condition: undefined })), JSON.parse(JSON.stringify(policy(stmt()))))
    ).toBe(true);
    const a = JSON.parse('{"Statement":[{"Effect":"Allow","__proto__":{"a":1}}]}') as unknown;
    const b = JSON.parse('{"Statement":[{"Effect":"Allow","__proto__":{"a":2}}]}') as unknown;
    expect(policiesEqual(a, b)).toBe(false);
    expect(policiesEqual(a, a)).toBe(true);
  });

  it('compares an object with no Statement, or a non-plain value, as before', () => {
    expect(canonicalPolicy({ Action: ['b', 'a'] })).toBeUndefined();
    expect(canonicalPolicy(new Date(0))).toBeUndefined();
    expect(canonicalPolicy(['x'])).toBeUndefined();
  });

  it('keeps the reorder strict for an undeclared type', () => {
    expect(groupDrift(policy(stmt()), policy(flipped), 'AWS::S3::BucketPolicy')).not.toEqual([]);
  });

  it('every unordered position: each permutation clean, a changed set drift', () => {
    const VALUES = ['v-a', 'v-b', 'v-c'];
    const perms = [
      ['v-a', 'v-b', 'v-c'],
      ['v-a', 'v-c', 'v-b'],
      ['v-b', 'v-a', 'v-c'],
      ['v-b', 'v-c', 'v-a'],
      ['v-c', 'v-a', 'v-b'],
      ['v-c', 'v-b', 'v-a'],
    ];
    const builds: Array<(l: string[]) => Statement> = [
      (l) => ({ Effect: 'Allow', Action: l, Resource: '*' }),
      (l) => ({ Effect: 'Allow', NotAction: l, Resource: '*' }),
      (l) => ({ Effect: 'Allow', Action: 'x', Resource: l }),
      (l) => ({ Effect: 'Allow', Action: 'x', NotResource: l }),
      (l) => ({ Effect: 'Allow', Action: 'x', Principal: { Service: l } }),
      (l) => ({ Effect: 'Deny', Action: 'x', NotPrincipal: { AWS: l } }),
      (l) => ({ Effect: 'Allow', Action: 'x', Condition: { StringEquals: { 'aws:k': l } } }),
    ];
    for (const build of builds) {
      for (const p of perms) {
        expect(groupDrift(policy(build(VALUES)), policy(build(p)))).toEqual([]);
        expect(groupDrift(policy(build(VALUES)), policy(build([...p, 'v-d'])))).not.toEqual([]);
        expect(groupDrift(policy(build(VALUES)), policy(build(p.slice(1))))).not.toEqual([]);
      }
    }
    const control = (l: string[]) => ({ Effect: 'Allow', Action: 'x', Custom: l });
    expect(groupDrift(policy(control(VALUES)), policy(control([...VALUES].reverse())))).not.toEqual(
      []
    );
  });

  it('leaves an undeclared key of a declared type strict', () => {
    const bag = (document: unknown) => ({ ResourcePolicyDocument: policy(stmt()), Other: document });
    expect(
      calculateResourceDrift(bag(policy(stmt())), bag(policy(flipped)), { resourceType: GROUP })
    ).toHaveLength(1);
  });

  it('cdkd drift reads the log group reorder clean and reports an added principal', async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
    const recorded = group(policy(stmt()));
    const compareGroup = async (live: Record<string, unknown>) => {
      const outcomes: Array<{
        kind: string;
        changes?: Array<{ path: string; stateValue: unknown; awsValue: unknown }>;
      }> = [];
      await compareDriftReadback({
        region: 'us-east-1',
        resolvePrincipalUniqueId: () => Promise.resolve(undefined),
        outcomes: outcomes as never,
        logger: logger as never,
        secretResolvers: {} as never,
        producerRegions: { regions: [], complete: true },
        stackSecretNames: new Map(),
        resource: {
          resourceType: GROUP,
          physicalId: 'lg',
          properties: recorded,
          observedProperties: recorded,
          attributes: {},
        } as never,
        logicalId: 'Lg',
        provider: {} as ResourceProvider,
        secrets: new Map(),
        printing: new Map(),
        aws: live,
      });
      expect(outcomes).toHaveLength(1);
      return outcomes[0]!;
    };
    expect((await compareGroup(group(policy(flipped)))).kind).toBe('clean');
    const added = policy(
      stmt({
        Principal: {
          Service: ['events.amazonaws.com', 'delivery.logs.amazonaws.com', 'sns.amazonaws.com'],
        },
      })
    );
    const outcome = await compareGroup(group(added));
    expect(outcome.kind).toBe('drifted');
    expect(outcome.changes!.every((c) => c.path.startsWith('ResourcePolicyDocument'))).toBe(true);
    expect(JSON.stringify(outcome.changes!.map((c) => c.awsValue))).toContain('sns.amazonaws.com');
  });

  it('the post-revert re-read reads the log group reorder as clean', async () => {
    const recorded = group(policy(stmt()));
    expect(
      sentDiffPaths(recorded, group(policy(flipped)), ['ResourcePolicyDocument'], {}, GROUP, recorded)
    ).toEqual([]);
    expect(
      sentDiffPaths(
        recorded,
        group(policy(stmt({ Principal: { Service: ['events.amazonaws.com'] } }))),
        ['ResourcePolicyDocument'],
        {},
        GROUP,
        recorded
      )
    ).not.toEqual([]);
  });
});
