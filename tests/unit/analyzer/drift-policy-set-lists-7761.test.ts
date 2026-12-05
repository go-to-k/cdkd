/**
 * go-to-k/cdkd#7761, a recurrence of #7264: IAM (`GetRole`, and Cloud Control
 * for the role), SQS, SNS and S3 return a policy's `Principal.Service` list in
 * a varying order (us-east-1, 2026-12-05: six back-to-back reads of each, every
 * holder read in at least four orders). #7264 closed the instance with a
 * per-type list of measured holders, so the next holder phantom-drifted until a
 * user hit it. The comparator now decides by SHAPE: two IAM policy documents,
 * of any type, under any key, at any depth, in either form, compare with their
 * set lists sorted.
 *
 * Generated over placements × types × forms × grammar positions × permutations,
 * driven through each entry point (`calculateResourceDrift` on both baselines,
 * `cdkd drift`'s `compareDriftReadback`, the post-revert `sentDiffPaths`): a
 * permutation is clean, a dropped / added / replaced / duplicated value is
 * drift. Types include ones no table ever named: a type gate fails them.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  calculateResourceDrift,
  equalModuloMarkedMask,
  equalModuloMask,
} from '../../../src/analyzer/drift-calculator.js';
import { verbatimEchoDriftKeys } from '../../../src/analyzer/drift-verbatim-paths.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

type Statement = Record<string, unknown>;
const VALUES = ['v-a', 'v-b', 'v-c'];
const permutations = (xs: string[]): string[][] =>
  xs.length <= 1
    ? [xs]
    : xs.flatMap((x, i) =>
        permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest])
      );

const POSITIONS: Array<[string, (list: string[]) => Statement]> = [
  ['Action', (l) => ({ Effect: 'Allow', Action: l, Resource: '*' })],
  ['NotAction', (l) => ({ Effect: 'Allow', NotAction: l, Resource: '*' })],
  ['Resource', (l) => ({ Effect: 'Allow', Action: 'x', Resource: l })],
  ['NotResource', (l) => ({ Effect: 'Allow', Action: 'x', NotResource: l })],
  ['Principal.Service', (l) => ({ Effect: 'Allow', Action: 'x', Principal: { Service: l } })],
  ['Principal.AWS', (l) => ({ Effect: 'Allow', Action: 'x', Principal: { AWS: l } })],
  ['Principal.Federated', (l) => ({ Effect: 'Allow', Action: 'x', Principal: { Federated: l } })],
  ['NotPrincipal.AWS', (l) => ({ Effect: 'Deny', Action: 'x', NotPrincipal: { AWS: l } })],
  [
    'Condition.StringEquals',
    (l) => ({ Effect: 'Allow', Action: 'x', Condition: { StringEquals: { 'aws:k': l } } }),
  ],
];

const policy = (...statements: Statement[]) => ({ Version: '2012-10-17', Statement: statements });

/** Where a document sits in a resource's properties, and in which form. */
const PLACEMENTS: Array<[string, (document: Record<string, unknown>) => Record<string, unknown>]> =
  [
    ['top-level object', (d) => ({ Name: 'n', PolicyDocument: d })],
    ['top-level JSON string', (d) => ({ Name: 'n', PolicyDocument: JSON.stringify(d) })],
    [
      'inline Policies[].PolicyDocument',
      (d) => ({ Name: 'n', Policies: [{ PolicyName: 'p', PolicyDocument: d }] }),
    ],
    ['nested object', (d) => ({ Name: 'n', ResourcePolicy: { PolicyDocument: d } })],
    [
      'nested JSON string in a list',
      (d) => ({ Name: 'n', Replicas: [{ Region: 'r', Policy: JSON.stringify(d) }] }),
    ],
  ];

/** Measured holders, the #7264 ones, and types no table names. */
const TYPES = [
  'AWS::IAM::Role',
  'AWS::IAM::ManagedPolicy',
  'AWS::SQS::QueuePolicy',
  'AWS::SNS::TopicPolicy',
  'AWS::S3::BucketPolicy',
  'AWS::Logs::ResourcePolicy',
  'AWS::OpenSearchService::Domain',
  'AWS::Example::NeverMeasured',
  undefined,
];

describe('generated: every placement, type, position and permutation (#7761)', () => {
  for (const [where, place] of PLACEMENTS) {
    for (const [name, build] of POSITIONS) {
      it(`${where} / ${name}: clean on each permutation, drift on a changed set`, () => {
        const state = place(policy(build(VALUES)));
        for (const resourceType of TYPES) {
          for (const union of [false, true]) {
            const d = (aws: Record<string, unknown>) =>
              calculateResourceDrift(state, aws, { resourceType, unionWalkObjects: union });
            for (const p of permutations(VALUES)) {
              expect(d(place(policy(build(p))))).toEqual([]);
              expect(d(place(policy(build(p.slice(1)))))).not.toEqual([]);
              expect(d(place(policy(build([...p, 'v-d']))))).not.toEqual([]);
              expect(d(place(policy(build([...p.slice(1), 'v-z']))))).not.toEqual([]);
              expect(d(place(policy(build([...p, p[0]!]))))).not.toEqual([]);
            }
          }
        }
      });
    }
  }

  it('keeps statement order and a non-grammar list positional', () => {
    const a: Statement = { Sid: 'A', Effect: 'Allow', Action: 'x', Resource: '*' };
    const b: Statement = { Sid: 'B', Effect: 'Deny', Action: 'y', Resource: '*' };
    for (const [, place] of PLACEMENTS) {
      expect(calculateResourceDrift(place(policy(a, b)), place(policy(b, a)))).not.toEqual([]);
      const custom = (l: string[]) => ({ Effect: 'Allow', Action: 'x', Custom: l });
      expect(
        calculateResourceDrift(place(policy(custom(VALUES))), place(policy(custom([...VALUES].reverse()))))
      ).not.toEqual([]);
    }
  });

  it('leaves a Statement without Effect (another grammar) positional', () => {
    const waf = (l: string[]) => ({ Rule: { Statement: { Action: l } } });
    expect(calculateResourceDrift(waf(VALUES), waf([...VALUES].reverse()))).not.toEqual([]);
  });
});

/**
 * The verbatim-echo documents on the TEMPLATE-ONLY baseline, where a fold
 * (one-element list as its scalar, a bare account id as its root ARN, a
 * Condition number as its string) and a reorder meet in one document.
 */
describe('verbatim-echo folds and a reorder in one document (#7761)', () => {
  const ROOT = (id: string) => `arn:aws:iam::${id}:root`;
  const cases: Array<[string, Statement, Statement]> = [
    [
      'one-element Action unwrapped + Service reordered',
      { Effect: 'Allow', Action: ['sts:AssumeRole'], Principal: { Service: ['b.com', 'a.com'] } },
      { Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: ['a.com', 'b.com'] } },
    ],
    [
      'bare account ids against root ARNs, reordered',
      {
        Effect: 'Allow',
        Action: 'sts:AssumeRole',
        Principal: { AWS: ['999999999999', ROOT('111111111111'), 'arn:aws:iam::222222222222:role/r'] },
      },
      {
        Effect: 'Allow',
        Action: 'sts:AssumeRole',
        Principal: { AWS: ['arn:aws:iam::222222222222:role/r', ROOT('111111111111'), ROOT('999999999999')] },
      },
    ],
    [
      'one-element Service unwrapped + Action reordered',
      { Effect: 'Allow', Action: ['sts:TagSession', 'sts:AssumeRole'], Principal: { Service: ['a.com'] } },
      { Effect: 'Allow', Action: ['sts:AssumeRole', 'sts:TagSession'], Principal: { Service: 'a.com' } },
    ],
    [
      'one-element Action unwrapped + Resource reordered',
      { Effect: 'Allow', Action: ['a:A'], Resource: ['r2', 'r1'] },
      { Effect: 'Allow', Action: 'a:A', Resource: ['r1', 'r2'] },
    ],
    [
      'Condition numbers as strings + values reordered',
      { Effect: 'Allow', Action: 'x', Resource: '*', Condition: { NumericEquals: { k: [2, 1] } } },
      { Effect: 'Allow', Action: 'x', Resource: '*', Condition: { NumericEquals: { k: ['1', '2'] } } },
    ],
  ];
  const ROLE = 'AWS::IAM::Role';
  const keys = verbatimEchoDriftKeys(ROLE);
  const role = (s: Statement) => ({ RoleName: 'r', AssumeRolePolicyDocument: { Statement: [s] } });

  for (const [name, template, live] of cases) {
    it(`${name}: clean`, () => {
      expect(
        calculateResourceDrift(role(template), role(live), { resourceType: ROLE, unionWalkPaths: keys })
      ).toEqual([]);
    });
  }

  it('a bare id whose root ARN names another account is drift', () => {
    expect(
      calculateResourceDrift(
        role({ Effect: 'Allow', Action: 'a', Principal: { AWS: ['111111111111', '222222222222'] } }),
        role({ Effect: 'Allow', Action: 'a', Principal: { AWS: [ROOT('333333333333'), ROOT('111111111111')] } }),
        { resourceType: ROLE, unionWalkPaths: keys }
      )
    ).not.toEqual([]);
  });

  it('a principal added beside a fold is drift', () => {
    expect(
      calculateResourceDrift(
        role({ Effect: 'Allow', Action: ['a'], Principal: { Service: ['b.com', 'a.com'] } }),
        role({ Effect: 'Allow', Action: 'a', Principal: { Service: ['a.com', 'b.com', 'c.com'] } }),
        { resourceType: ROLE, unionWalkPaths: keys }
      )
    ).not.toEqual([]);
  });
});

/** The measured instance through `cdkd drift`'s comparison and the post-revert re-read. */
describe('the measured role trust policy, through each entry point (#7761)', () => {
  const ROLE = 'AWS::IAM::Role';
  const trust = (services: string[]) => ({
    RoleName: 'edge',
    AssumeRolePolicyDocument: policy({
      Effect: 'Allow',
      Principal: { Service: services },
      Action: 'sts:AssumeRole',
    }),
  });
  const recorded = trust(['lambda.amazonaws.com', 'edgelambda.amazonaws.com']);
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  const compare = async (live: Record<string, unknown>, observed: boolean) => {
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
        resourceType: ROLE,
        physicalId: 'edge',
        properties: recorded,
        ...(observed ? { observedProperties: recorded } : {}),
        attributes: {},
      } as never,
      logicalId: 'EdgeRole',
      provider: {} as ResourceProvider,
      secrets: new Map(),
      printing: new Map(),
      aws: live,
    });
    expect(outcomes).toHaveLength(1);
    return outcomes[0]!;
  };

  for (const observed of [true, false]) {
    it(`cdkd drift reads the swapped services clean (${observed ? 'observed' : 'template-only'} baseline)`, async () => {
      expect((await compare(trust(['edgelambda.amazonaws.com', 'lambda.amazonaws.com']), observed)).kind).toBe(
        'clean'
      );
    });

    it(`cdkd drift reports an added service with the live value (${observed ? 'observed' : 'template-only'})`, async () => {
      const live = trust(['edgelambda.amazonaws.com', 'lambda.amazonaws.com', 'states.amazonaws.com']);
      const outcome = await compare(live, observed);
      expect(outcome.kind).toBe('drifted');
      expect(JSON.stringify(outcome.changes!.map((c) => c.awsValue))).toContain('states.amazonaws.com');
    });
  }

  it('the post-revert re-read reads the swap clean and an extra service as a difference', () => {
    expect(
      sentDiffPaths(
        recorded,
        trust(['edgelambda.amazonaws.com', 'lambda.amazonaws.com']),
        ['AssumeRolePolicyDocument'],
        {},
        ROLE,
        recorded
      )
    ).toEqual([]);
    expect(
      sentDiffPaths(
        recorded,
        trust(['edgelambda.amazonaws.com', 'lambda.amazonaws.com', 'states.amazonaws.com']),
        ['AssumeRolePolicyDocument'],
        {},
        ROLE,
        recorded
      )
    ).not.toEqual([]);
  });
});

/**
 * The mask comparisons stay POSITIONAL: a mask stands for the element at its
 * position, so sorting a policy's lists there would pair a mask with another
 * element (a live secret then read as the uncertified value's neighbour) or
 * move it off its NoEcho coordinate.
 */
describe('the mask comparisons keep policy lists positional (#7761 review)', () => {
  const M = '***';
  const doc = (resource: string[]) => ({
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: resource }],
  });
  const policies = (resource: string[]) => [{ PolicyName: 'p', PolicyDocument: doc(resource) }];

  it('equalModuloMask: a reorder beside a mask is not equal', () => {
    expect(equalModuloMask(policies([M, 'zzz']), policies(['zzz', 'abc']), M)).toBe(false);
    expect(equalModuloMask(policies([M, 'zzz']), policies(['abc', 'zzz']), M)).toBe(true);
    // Same order: the mask still pairs with its own live value.
    expect(equalModuloMask(policies(['aaa', M]), policies(['aaa', 'secret']), M)).toBe(true);
  });

  it('equalModuloMarkedMask: the mask stays on its marked coordinate', () => {
    const marked = ['Policies', 0, 'PolicyDocument', 'Statement', 0, 'Resource', 1];
    const isMarked = (c: readonly (string | number)[]) =>
      c.length >= marked.length && marked.every((seg, i) => String(seg) === String(c[i]));
    expect(
      equalModuloMarkedMask(
        policies(['arn:b', M]),
        policies(['arn:b', 'arn:secret']),
        M,
        ['Policies'],
        isMarked
      )
    ).toBe(true);
  });
});

describe('a real change beside a reorder reports only itself (#7761 review)', () => {
  const T = 'AWS::Example::Unlisted';
  const services = (l: string[]) => ({ Service: l });
  it('a single-object Statement: the Action change, not the reordered principals', () => {
    const doc = (action: string, l: string[]) => ({
      PolicyDocument: { Version: '2012-10-17', Statement: { Effect: 'Allow', Action: action, Principal: services(l) } },
    });
    for (const union of [false, true]) {
      const changes = calculateResourceDrift(doc('a:A', ['x', 'y']), doc('a:B', ['y', 'x']), {
        resourceType: T,
        unionWalkObjects: union,
      });
      expect(changes.map((c) => c.path)).toEqual(['PolicyDocument.Statement.Action']);
      expect(changes[0]!.stateValue).toBe('a:A');
      expect(changes[0]!.awsValue).toBe('a:B');
    }
  });
  it('a list Statement: the Version change, not the reordered statement list', () => {
    const doc = (version: string, l: string[]) => ({
      PolicyDocument: { Version: version, Statement: [{ Effect: 'Allow', Action: 'a:A', Principal: services(l) }] },
    });
    const changes = calculateResourceDrift(doc('2012-10-17', ['x', 'y']), doc('2008-10-17', ['y', 'x']), {
      resourceType: T,
    });
    expect(changes.map((c) => c.path)).toEqual(['PolicyDocument.Version']);
  });
});

describe('a Condition list of numbers or booleans is a set too (#7761 review)', () => {
  const doc = (v: unknown[]) => ({
    PolicyDocument: policy({ Effect: 'Allow', Action: 'x', Condition: { NumericEquals: { k: v } } }),
  });
  it('reads a reorder clean and a changed value as drift', () => {
    expect(calculateResourceDrift(doc([1, 2]), doc([2, 1]))).toEqual([]);
    expect(calculateResourceDrift(doc([true, false]), doc([false, true]))).toEqual([]);
    expect(calculateResourceDrift(doc([1, 2]), doc([2, 3]))).not.toEqual([]);
    expect(calculateResourceDrift(doc([1, 2]), doc(['2', 1]))).not.toEqual([]);
    expect(calculateResourceDrift(doc([1, 1, 2]), doc([2, 1]))).not.toEqual([]);
  });
});
