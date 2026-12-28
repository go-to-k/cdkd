/**
 * go-to-k/cdkd#8661: each writer site's own arms around
 * `baselineHoldingExpected` (the class invariant over every writer and value
 * shape is `expected-baseline-class-8661.test.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const createOnly = vi.hoisted(() => ({ paths: [] as string[][] }));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: vi.fn(async () => createOnly.paths),
}));

import {
  captureObservedForImportedResources,
  ObservedBaselineRefusals,
} from '../../../src/cli/commands/import.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import { revertSentKeys } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { driftLookupsBarred } from '../../../src/provisioning/drift-lookup-scope.js';
import { STATE_SCHEMA_VERSION_CURRENT, type ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::SQS::Queue';
const ID = 'Queue';
const SECRET_REF = '{{resolve:secretsmanager:s8661:SecretString}}';

function record(properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
    resourceType: TYPE,
    properties,
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

function provider(read: () => Record<string, unknown>, extra: Partial<ResourceProvider> = {}): ResourceProvider {
  return {
    readCurrentState: async () => structuredClone(read()),
    ...extra,
  } as unknown as ResourceProvider;
}

async function driftPaths(rec: ResourceState, live: Record<string, unknown>): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource: rec,
    logicalId: ID,
    provider: provider(() => live),
    comparisonBaseline: rec.observedProperties ?? rec.properties ?? {},
    aws: live,
    resolvePrincipalUniqueId: async () => undefined,
  });
  return changes.map((c) => c.path).sort();
}

function captureWith(p: ResourceProvider): ObservedCapture {
  return new ObservedCapture({
    logger: { debug: () => {}, warn: () => {} },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: { getProviderFor: () => ({ provider: p, provisionedBy: 'sdk' }) } as never,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
}

afterEach(() => {
  delete process.env['CDKD_NO_WAIT'];
  createOnly.paths = [];
});

describe('A: the deploy-start refresh of a record with no baseline', () => {
  it('a missed capture, a change out of band, a NO_CHANGE deploy: drift reports it, then a restore clears it', async () => {
    const live = { VisibilityTimeout: 61, QueueArn: 'arn' };
    const rec = record({ VisibilityTimeout: 60 }, { observedCaptureMissed: true });
    const resources = { [ID]: rec };
    const capture = captureWith(provider(() => live));
    capture.kickOffAutoRefreshObservedProperties(resources, { imports: [], outputReads: [] } as never);
    await capture.drainObservedCaptures(resources, { [ID]: rec });
    expect(rec.observedProperties).toEqual({ VisibilityTimeout: 60, QueueArn: 'arn' });
    expect(rec.observedCaptureMissed).toBeUndefined();
    expect(await driftPaths(rec, live)).toEqual(['VisibilityTimeout']);
    expect(await driftPaths(rec, { ...live, VisibilityTimeout: 60 })).toEqual([]);
  });

  it("an own write's capture supersedes the refresh: its read is installed as read", async () => {
    const live = { VisibilityTimeout: 61 };
    const p = provider(() => live);
    const rec = record({ VisibilityTimeout: 60 });
    const resources = { [ID]: rec };
    const capture = captureWith(p);
    capture.kickOffAutoRefreshObservedProperties(resources, { imports: [], outputReads: [] } as never);
    capture.kickOffObservedCapture(p, ID, rec.physicalId, TYPE, {}, { afterOwnWrite: true });
    await capture.drainObservedCaptures(resources, {});
    expect(rec.observedProperties).toEqual(live);
  });

  it('compares with every canonicalizer lookup barred, and a secret-bearing key keeps the read', async () => {
    const barred: boolean[] = [];
    const live = { VisibilityTimeout: 61, RedrivePolicy: 'plain' };
    const p = provider(() => live, {
      canonicalizeDriftPair: async (_t: string, baseline: Record<string, unknown>, aws: Record<string, unknown>) => {
        barred.push(driftLookupsBarred());
        return { baseline, aws };
      },
    } as Partial<ResourceProvider>);
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record({ VisibilityTimeout: 60, RedrivePolicy: SECRET_REF }),
      read: live,
      provider: p,
    });
    expect(barred).toEqual([true]);
    expect(driftLookupsBarred()).toBe(false);
    expect(out.seeded).toEqual(['VisibilityTimeout']);
    expect(out.baseline['RedrivePolicy']).toBe('plain');
  });

  it.each([
    ['a member', { P: { Arn: { 'Fn::GetAtt': ['B', 'Arn'] }, N: 1 } }, { P: { Arn: 'arn', N: 2 } }, { P: { Arn: 'arn', N: 1 } }],
    ['a member the read lacks', { P: { Arn: { Ref: 'B' }, N: 1 } }, { P: { N: 2 } }, { P: { Arn: { Ref: 'B' }, N: 1 } }],
    ['a name AWS holds under another prefix', { P: { A: { 'Fn::Sub': 'x-${B}' } }, N: 1 }, { P: { A: 'y-b' }, N: 1 }, { P: { A: { 'Fn::Sub': 'x-${B}' } }, N: 1 }],
    ['a name its reference spells', { P: { A: { 'Fn::Join': ['-', ['x', { Ref: 'B' }, 'z']] } }, N: 1 }, { P: { A: 'x-b-z' }, N: 2 }, { P: { A: 'x-b-z' }, N: 1 }],
    ['a name AWS holds with another middle', { P: { A: { 'Fn::Sub': '${A}-mid-${B}' } }, N: 1 }, { P: { A: 'a-other-b' }, N: 1 }, { P: { A: { 'Fn::Sub': '${A}-mid-${B}' } }, N: 1 }],
    ['a Sub variable with another value', { P: { 'Fn::Sub': ['${E}-${B}', { E: 'prod', B: { Ref: 'B' } }] }, N: 1 }, { P: 'dev-b', N: 1 }, { P: { 'Fn::Sub': ['${E}-${B}', { E: 'prod', B: { Ref: 'B' } }] }, N: 1 }],
    ['a Sub variable with its value', { P: { 'Fn::Sub': ['${E}-${B}', { E: 'prod', B: { Ref: 'B' } }] }, N: 1 }, { P: 'prod-b', N: 1 }, { P: 'prod-b', N: 1 }],
    ['a tag with another prefix', { Tags: [{ Key: 'a', Value: { 'Fn::Sub': 'prod-${X}' } }] }, { Tags: [{ Key: 'a', Value: 'dev-x' }] },
      { Tags: [{ Key: 'a', Value: { 'Fn::Sub': 'prod-${X}' } }] }],
    ['two tags of one reference with two values', { Tags: ['a', 'b'].map((Key) => ({ Key, Value: { Ref: 'X' } })) },
      { Tags: [{ Key: 'a', Value: 'x' }, { Key: 'b', Value: 'y' }] }, { Tags: ['a', 'b'].map((Key) => ({ Key, Value: { Ref: 'X' } })) }],
    ['tags in a shape cdkd does not read', { Tags: { 'Fn::If': ['C', [{ key: 'a', value: '1' }], []] }, N: 1 }, { Tags: [{ key: 'a', value: '1' }], N: 2 }, { Tags: [{ key: 'a', value: '1' }], N: 1 }],
    ['a choice cdkd did not make', { P: { 'Fn::If': ['C', 'a', { Ref: 'AWS::NoValue' }] }, N: 1 }, { P: 'a', N: 2 }, { P: { 'Fn::If': ['C', 'a', { Ref: 'AWS::NoValue' }] }, N: 1 }],
    ['a text with a choice in it', { P: { 'Fn::Join': ['-', ['prod', { 'Fn::If': ['C', 'a', { Ref: 'AWS::NoValue' }] }]] }, N: 1 }, { P: 'prod', N: 2 }, { P: { 'Fn::Join': ['-', ['prod', { 'Fn::If': ['C', 'a', { Ref: 'AWS::NoValue' }] }]] }, N: 1 }],
    ['a pick from literals', { P: { 'Fn::Select': [{ Ref: 'I' }, ['a', 'b']] }, N: 1 }, { P: 'c', N: 2 }, { P: { 'Fn::Select': [{ Ref: 'I' }, ['a', 'b']] }, N: 1 }],
    ['a part of an unknown text', { P: { 'Fn::Select': [5, { 'Fn::Split': [':', { Ref: 'B' }] }] }, N: 1 }, { P: 'x', N: 2 }, { P: 'x', N: 1 }],
    ['a list where a text is spelled', { P: { 'Fn::Sub': 'x-${B}' }, N: 1 }, { P: ['x-b'], N: 2 }, { P: { 'Fn::Sub': 'x-${B}' }, N: 1 }],
    ['tags cdkd did not choose', { Tags: { 'Fn::If': ['C', [{ Key: 'a', Value: '1' }], []] } }, { Tags: [{ Key: 'a', Value: '2' }] }, { Tags: { 'Fn::If': ['C', [{ Key: 'a', Value: '1' }], []] } }],
    ['one source AWS holds in one of two rules', { L: [22, 443].map((Port) => ({ Port, G: { Ref: 'G' } })) },
      { L: [{ Port: 22, G: 'g' }, { Port: 443, G: 'h' }] }, { L: [22, 443].map((Port) => ({ Port, G: { Ref: 'G' } })) }],
    ['a tag AWS lacks', { Tags: [{ Key: 'a', Value: { Ref: 'B' } }] }, { Tags: [{ Key: 'b', Value: 'v' }] },
      { Tags: [{ Key: 'b', Value: 'v' }, { Key: 'a', Value: { Ref: 'B' } }] }],
    ['names listed in another order', { L: [{ 'Fn::Sub': 'x-${A}' }, { Ref: 'B' }], N: 1 }, { L: ['b', 'x-a'], N: 2 }, { L: ['x-a', 'b'], N: 1 }],
    ['a block the read lacks', { P: { I: { Arn: { Ref: 'B' } } }, N: 1 }, { N: 2 }, { N: 1 }],
    ['a block the read holds empty', { P: { D: { Arn: { Ref: 'B' } } }, N: 1 }, { P: { D: {} }, N: 2 }, { P: { D: { Arn: { Ref: 'B' } } }, N: 1 }],
    ['a nested block the read lacks', { P: { I: { Arn: { Ref: 'B' } }, N: 1 } }, { P: { N: 2 } }, { P: { I: { Arn: { Ref: 'B' } }, N: 1 } }],
    [
      'one tag',
      { Tags: [{ Key: 'a', Value: { Ref: 'B' } }, { Key: 'b', Value: 'want' }] },
      { Tags: [{ Key: 'a', Value: 'live' }, { Key: 'b', Value: 'moved' }] },
      { Tags: [{ Key: 'a', Value: 'live' }, { Key: 'b', Value: 'want' }] },
    ],
    ['the whole key', { P: { Ref: 'B' }, N: 1 }, { P: 'arn', N: 2 }, { P: 'arn', N: 1 }],
    ['a list item', { P: { L: ['x', { Ref: 'B' }], N: 1 } }, { P: { L: ['b', 'x'], N: 2 } }, { P: { L: ['x', 'b'], N: 1 } }],
    [
      'a list item beside one added outside cdkd',
      { D: { S: [{ P: { AWS: { 'Fn::GetAtt': ['R', 'Arn'] } }, A: 'x' }] } },
      { D: { S: [{ P: { AWS: 'arn' }, A: 'x' }, { P: '*', A: 'x' }] } },
      { D: { S: [{ P: { AWS: 'arn' }, A: 'x' }] } },
    ],
    [
      'a list item two of AWS\'s could be (kept, so drift reports it)',
      { D: { S: [{ P: { Ref: 'R' }, A: 'x' }] } },
      { D: { S: [{ P: 'a', A: 'x' }, { P: 'b', A: 'x' }] } },
      { D: { S: [{ P: { Ref: 'R' }, A: 'x' }] } },
    ],
    [
      'a list item with members AWS filled in',
      { L: [{ B: '1' }, { A: { Ref: 'R' }, B: '5' }], N: 1 },
      { L: [{ A: 'a', B: 5, X: 'd' }, { B: 1, X: 'd' }], N: 2 },
      { L: [{ B: 1, X: 'd' }, { A: 'a', B: 5, X: 'd' }], N: 1 },
    ],
    ['a list of references', { L: [{ Ref: 'A' }, { Ref: 'B' }], N: 1 }, { L: ['a', 'b'], N: 2 }, { L: ['a', 'b'], N: 1 }],
    ['a list of references and one added outside cdkd', { L: [{ Ref: 'A' }] }, { L: ['a', 'b'] }, { L: [{ Ref: 'A' }] }],
    [
      'a list item whose literal list differs',
      { D: { S: [{ P: { Ref: 'R' }, A: ['x', 'y'] }] } },
      { D: { S: [{ P: 'other', A: ['x'] }] } },
      { D: { S: [{ P: { Ref: 'R' }, A: ['x', 'y'] }] } },
    ],
    [
      'a whole list item two of AWS\'s could be',
      { Targets: [{ 'Fn::GetAtt': ['T', 'Def'] }] },
      { Targets: [{ Id: 'a', Arn: 'x' }, { Id: 'b', Arn: 'y' }] },
      { Targets: [{ 'Fn::GetAtt': ['T', 'Def'] }] },
    ],
    [
      'list items cdkd cannot tell apart',
      { L: [{ P: 1, G: { Ref: 'A' } }, { P: 1, G: { Ref: 'B' } }], N: 1 },
      { L: [{ P: 1, G: 'a' }, { P: 1, G: 'b' }], N: 2 },
      { L: [{ P: 1, G: 'a' }, { P: 1, G: 'b' }], N: 1 },
    ],
    ['a block AWS returns in another shape', { D: { A: { Ref: 'R' } }, N: 1 }, { D: [{ A: 'a' }], N: 1 }, { D: { A: { Ref: 'R' } }, N: 1 }],
    ['every tag', { Tags: { 'Fn::GetAtt': ['B', 'Tags'] }, N: 1 }, { Tags: [{ Key: 'a', Value: 'v' }], N: 2 }, { Tags: [{ Key: 'a', Value: 'v' }], N: 1 }],
  ])('an unresolved intrinsic stays as read (go-to-k/cdkd#8854): %s', async (_n, properties, live, want) => {
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record(properties),
      read: live,
      provider: provider(() => live),
    });
    expect(out.baseline).toEqual(want);
  });

  it('a key the read lacks is seeded only where the route reads it whenever set', async () => {
    const seed = (keys: string[] | undefined) =>
      baselineHoldingExpected({
        logicalId: ID,
        record: record({ DelaySeconds: 5, VisibilityTimeout: 60 }),
        read: { VisibilityTimeout: 60 },
        provider: provider(() => ({}), keys === undefined ? {} : ({ getDriftReadbackKeys: () => keys } as Partial<ResourceProvider>)),
      });
    expect((await seed(['DelaySeconds', 'VisibilityTimeout'])).seeded).toEqual(['DelaySeconds']);
    expect((await seed(['VisibilityTimeout'])).seeded).toEqual([]);
    expect((await seed(undefined)).seeded).toEqual([]);
    // A Cloud Control model may never hold a key it was sent (#8171): no evidence.
    const cc = await baselineHoldingExpected({
      logicalId: ID,
      record: record({ DelaySeconds: 5 }, { provisionedBy: 'cc-api' }),
      read: {},
      provider: provider(() => ({})),
    });
    expect(cc.seeded).toEqual([]);
  });

  it('a secret on the earlier baseline keeps the read; tags in a shape cdkd cannot merge are named', async () => {
    const kept = await baselineHoldingExpected({
      logicalId: ID,
      record: record(
        { Cfg: { a: 'x', b: 1 } },
        { observedProperties: { Cfg: { a: SECRET_REF, b: 1 } } }
      ),
      read: { Cfg: { a: 'plain', b: 2 } },
      provider: provider(() => ({})),
    });
    // The plain member beside the secret keeps the earlier value (#9581); the secret keeps the read.
    expect(kept).toMatchObject({ seeded: ['Cfg'], unseeded: [] });
    expect(kept.baseline).toEqual({ Cfg: { a: 'plain', b: 1 } });
    const tags = await baselineHoldingExpected({
      logicalId: ID,
      record: record({ Tags: 'not-a-tag-list' }),
      read: { Tags: [{ Key: 'a', Value: 'b' }] },
      provider: provider(() => ({}), { getDriftReadbackKeys: () => ['Tags'] } as Partial<ResourceProvider>),
    });
    expect(tags.unseeded).toEqual([{ key: 'Tags', reason: 'tags-shape' }]);
    expect(tags.baseline).toEqual({ Tags: [{ Key: 'a', Value: 'b' }] });
  });

  it('no route, or a comparison that throws, installs the read and says it compared nothing', async () => {
    const read = { VisibilityTimeout: 61 };
    expect(
      await baselineHoldingExpected({ logicalId: ID, record: record({ VisibilityTimeout: 60 }), read, provider: undefined })
    ).toEqual({ baseline: read, seeded: [], unseeded: [], compared: false });
    const throwing = provider(() => read, {
      getDriftUnknownPaths: () => {
        throw new Error('boom');
      },
    } as Partial<ResourceProvider>);
    const out = await baselineHoldingExpected({ logicalId: ID, record: record({ VisibilityTimeout: 60 }), read, provider: throwing });
    expect(out).toEqual({ baseline: read, seeded: [], unseeded: [], compared: false });
    // At the refresh site: a route that cannot be resolved installs the read.
    const rec = record({ VisibilityTimeout: 60 });
    const resources = { [ID]: rec };
    const capture = new ObservedCapture({
      logger: { debug: () => {}, warn: () => {} },
      options: { captureObservedState: true, dryRun: false },
      resolver: {} as never,
      providerRegistry: {
        getProviderFor: vi
          .fn()
          .mockReturnValueOnce({ provider: provider(() => read), provisionedBy: 'sdk' })
          .mockImplementation(() => {
            throw new Error('unsupported');
          }),
      } as never,
      printingSecretsFor: () => undefined,
      fingerprintNoEchoValues: () => undefined,
      provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
    });
    capture.kickOffAutoRefreshObservedProperties(resources, { imports: [], outputReads: [] } as never);
    await capture.drainObservedCaptures(resources, { [ID]: rec });
    expect(rec.observedProperties).toEqual(read);
  });

  it('a verbatim-echo policy document: a member AWS gained is drift, never a default', async () => {
    const doc = {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }],
    };
    const policy = (extra: Partial<ResourceState> = {}) =>
      record({ PolicyDocument: doc, ManagedPolicyName: 'p' }, { resourceType: 'AWS::IAM::ManagedPolicy', ...extra });
    const reads = {
      added: { ManagedPolicyName: 'p', PolicyDocument: { ...doc, Id: 'added' } },
      condition: {
        ManagedPolicyName: 'p',
        PolicyDocument: {
          ...doc,
          Statement: [{ ...doc.Statement[0], Condition: { Bool: { 'aws:SecureTransport': 'true' } } }],
        },
      },
    };
    for (const read of Object.values(reads)) {
      const out = await baselineHoldingExpected({ logicalId: ID, record: policy(), read, provider: provider(() => read) });
      expect(out.seeded).toEqual(['PolicyDocument']);
      const seeded = policy({ observedProperties: out.baseline });
      expect(await driftPaths(seeded, read)).not.toEqual([]);
      expect(await driftPaths(seeded, { ManagedPolicyName: 'p', PolicyDocument: doc })).toEqual([]);
    }
  });

  it('a statement holding an unresolved reference never absorbs a grant added outside cdkd', async () => {
    const statement = (aws: unknown, extra: Record<string, unknown> = {}) => ({
      Effect: 'Allow',
      Principal: { AWS: aws },
      Action: ['sqs:SendMessage', 'sqs:GetQueueUrl'],
      Resource: '*',
      ...extra,
    });
    const literal = { Effect: 'Allow', Principal: { Service: 's' }, Action: 'sqs:SendMessage', Resource: '*' };
    const ref = { 'Fn::GetAtt': ['Role', 'Arn'] };
    const policy = (properties: Record<string, unknown>) => ({ PolicyDocument: properties, Queues: ['q'] });
    const queuePolicy = (extra: Partial<ResourceState> = {}) =>
      record(policy({ Statement: [statement(ref), literal] }), {
        resourceType: 'AWS::SQS::QueuePolicy',
        ...extra,
      });
    const clean = [
      { ...statement('arn'), Action: ['sqs:GetQueueUrl', 'sqs:SendMessage'] },
      literal,
    ];
    const captured = async (live: unknown[]) => {
      const read = policy({ Statement: live });
      const out = await baselineHoldingExpected({
        logicalId: ID,
        record: queuePolicy(),
        read,
        provider: provider(() => read),
      });
      return driftPaths(queuePolicy({ observedProperties: out.baseline }), read);
    };
    expect(await captured(clean)).toEqual([]);
    expect(await captured([statement('arn', { Principal: { AWS: 'arn', Service: 'x' } }), literal])).not.toEqual([]);
    expect(await captured([statement('arn'), { ...literal, Principal: { Service: 's', AWS: '*' } }])).not.toEqual([]);
    expect(await captured([statement('arn', { Condition: {} }), literal])).not.toEqual([]);
    expect(await captured([...clean, statement('*')])).not.toEqual([]);
    expect(await captured([statement(['arn', '*']), literal])).not.toEqual([]);
    expect(await captured([statement('*'), statement('arn')])).not.toEqual([]);
  });

  it.each([
    ['a scalar principal', { Statement: { Effect: 'Allow', Principal: { AWS: { Ref: 'R' } }, Action: 'a', Resource: '*' } },
      { Statement: { Effect: 'Allow', Principal: { AWS: ['arn', '*'] }, Action: 'a', Resource: '*' } }, false],
    ['a bare account id', { Statement: [{ Effect: 'Allow', Principal: { AWS: '123456789012' }, Action: 'a', Resource: { Ref: 'R' } }] },
      { Statement: [{ Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::123456789012:root' }, Action: 'a', Resource: 'q' }] }, true],
    ['an object statement AWS returns as a list',
      { Statement: { Effect: 'Allow', Principal: '*', Action: 'a', Resource: '*', Condition: { ArnEquals: { 'aws:SourceArn': { Ref: 'T' } } } } },
      { Version: '2008-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: '*', Condition: { ArnEquals: { 'aws:SourceArn': 'arn' } } }] }, true],
    ['an object statement whose condition AWS lost',
      { Statement: { Effect: 'Allow', Principal: '*', Action: 'a', Resource: '*', Condition: { ArnEquals: { 'aws:SourceArn': { Ref: 'T' } } } } },
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: '*' }] }, false],
    ['a whole principal of one value', { Statement: [{ Effect: 'Allow', Principal: { Ref: 'P' }, Action: 'a', Resource: '*' }] },
      { Statement: [{ Effect: 'Allow', Principal: { AWS: 'arn' }, Action: 'a', Resource: '*' }] }, true],
    ['a whole statement', { Statement: [{ 'Fn::If': ['C', { Effect: 'Allow' }, { Ref: 'AWS::NoValue' }] }] },
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'sqs:*', Resource: '*' }] }, false],
    ['a whole principal of two values', { Statement: [{ Effect: 'Allow', Principal: { Ref: 'P' }, Action: 'a', Resource: '*' }] },
      { Statement: [{ Effect: 'Allow', Principal: { AWS: ['arn', '*'] }, Action: 'a', Resource: '*' }] }, false],
    ['a principal AWS widened to anyone', { Statement: [{ Effect: 'Allow', Principal: { AWS: { 'Fn::GetAtt': ['R', 'Arn'] } }, Action: 'a', Resource: '*' }] },
      { Statement: [{ Effect: 'Allow', Principal: { AWS: '*' }, Action: 'a', Resource: '*' }] }, false],
    ['a resource whose reference spells its wildcard', { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: { 'Fn::Join': ['', [{ Ref: 'B' }, '/*']] } }] },
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: 'arn/*' }] }, true],
    ['a bucket and its objects AWS lists in either order',
      { Statement: ['s', 'r'].map((Action) => ({ Effect: 'Allow', Principal: '*', Action, Resource: [{ 'Fn::GetAtt': ['B', 'Arn'] }, { 'Fn::Join': ['', [{ Ref: 'B' }, '/*']] }] })) },
      { Statement: [['s', ['arn', 'arn/*']], ['r', ['arn/*', 'arn']]].map(([Action, Resource]) => ({ Effect: 'Allow', Principal: '*', Action, Resource })) }, true],
    ['two roles AWS lists in either order',
      { Statement: ['s', 'r'].map((Action) => ({ Effect: 'Allow', Principal: { AWS: [{ Ref: 'A' }, { Ref: 'B' }] }, Action, Resource: '*' })) },
      { Statement: [['s', ['a', 'b']], ['r', ['b', 'a']]].map(([Action, AWS]) => ({ Effect: 'Allow', Principal: { AWS }, Action, Resource: '*' })) }, true],
    ['a log group, whose ARN ends in a wildcard', { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: { 'Fn::GetAtt': ['G', 'Arn'] } }] },
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: 'arn:aws:logs:us-east-1:123456789012:log-group:g:*' }] }, true],
    ['a prefix AWS widened', { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: { 'Fn::Sub': '${B.Arn}/team/*' } }] },
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: 'arn/*' }] }, false],
    ['a name AWS widened by one character', { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: { 'Fn::Join': ['', [{ Ref: 'B' }, '/r.csv']] } }] },
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: 'arn/r.cs?' }] }, false],
    ['one of two roles AWS replaced in one statement',
      { Statement: ['s', 'r'].map((Action) => ({ Effect: 'Allow', Principal: { AWS: [{ Ref: 'A' }, { Ref: 'B' }] }, Action, Resource: '*' })) },
      { Statement: [['s', ['a', 'b']], ['r', ['a', 'c']]].map(([Action, AWS]) => ({ Effect: 'Allow', Principal: { AWS }, Action, Resource: '*' })) }, false],
    ['a principal AWS replaced in one of two alike statements',
      { Statement: ['Q1', 'Q2'].map((Q) => ({ Effect: 'Allow', Principal: { AWS: { Ref: 'R' } }, Action: 'a', Resource: { Ref: Q } })) },
      { Statement: [['r', 'q1'], ['other', 'q2']].map(([AWS, Resource]) => ({ Effect: 'Allow', Principal: { AWS }, Action: 'a', Resource })) }, false],
    ['two alike statements of one principal',
      { Statement: ['Q1', 'Q2'].map((Q) => ({ Effect: 'Allow', Principal: { AWS: { Ref: 'R' } }, Action: 'a', Resource: { Ref: Q } })) },
      { Statement: ['q2', 'q1'].map((Resource) => ({ Effect: 'Allow', Principal: { AWS: 'r' }, Action: 'a', Resource })) }, true],
    ['one role of a pair AWS holds as a third',
      { Statement: [{ Effect: 'Allow', Principal: { AWS: [{ Ref: 'X' }, { Ref: 'Y' }] }, Action: 'a', Resource: '*' }, { Effect: 'Allow', Principal: { AWS: { Ref: 'X' } }, Action: 'b', Resource: '*' }] },
      { Statement: [{ Effect: 'Allow', Principal: { AWS: ['ra', 'rb'] }, Action: 'a', Resource: '*' }, { Effect: 'Allow', Principal: { AWS: 'rc' }, Action: 'b', Resource: '*' }] }, false],
    ['a log group AWS widened by one character',
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: '*', Condition: { ArnLike: { 'aws:SourceArn': { 'Fn::GetAtt': ['L', 'Arn'] } } } }] },
      { Statement: [{ Effect: 'Allow', Principal: '*', Action: 'a', Resource: '*', Condition: { ArnLike: { 'aws:SourceArn': 'arn:aws:logs:us-east-1:111111111111:log-group:prod?:*' } } }] }, false],
    ['a conditional action AWS widened', { Statement: [{ Effect: 'Allow', Principal: '*', Action: { 'Fn::If': ['C', ['s3:GetObject', { Ref: 'X' }], ['s3:ListBucket']] }, Resource: '*' }] }, { Statement: [{ Effect: 'Allow', Principal: '*', Action: ['s3:*', 's3:PutObject'], Resource: '*' }] }, false],
    ['one role AWS holds in one of two statements',
      { Statement: ['s', 'r'].map((Action) => ({ Effect: 'Allow', Principal: { AWS: { 'Fn::GetAtt': ['R', 'Arn'] } }, Action, Resource: '*' })) },
      { Statement: [['s', 'arn'], ['r', '*']].map(([Action, AWS]) => ({ Effect: 'Allow', Principal: { AWS }, Action, Resource: '*' })) }, false],
    ['two pairs of alike statements',
      { Statement: ['s', 's', 'r', 'r'].map((Action, i) => ({ Effect: 'Allow', Principal: { AWS: { Ref: `R${i}` } }, Action, Resource: '*' })) },
      { Statement: ['s', 's', 'r', 'r'].map((Action, i) => ({ Effect: 'Allow', Principal: { AWS: `arn${i}` }, Action, Resource: '*' })) }, true],
  ])('a policy with an unresolved reference: %s', async (_n, declared, live, isClean) => {
    const rec = (extra: Partial<ResourceState> = {}) =>
      record({ PolicyDocument: declared, Queues: ['q'] }, { resourceType: 'AWS::SQS::QueuePolicy', ...extra });
    const read = { PolicyDocument: live, Queues: ['q'] };
    const out = await baselineHoldingExpected({ logicalId: ID, record: rec(), read, provider: provider(() => read) });
    expect((await driftPaths(rec({ observedProperties: out.baseline }), read)).length === 0).toBe(isClean);
    if (JSON.stringify(declared).includes('Condition')) expect(JSON.stringify(out.baseline)).toContain('aws:SourceArn');
  });

  const inline = (Resource: unknown, extra = {}) => ({ Effect: 'Allow', Action: 'a', Resource, ...extra });
  const condition = (arn: unknown) => ({ Condition: { ArnEquals: { 'aws:SourceArn': arn } } });
  it.each([
    ['AWS::IAM::Role', 'Policies', [{ PolicyName: 'p', PolicyDocument: { Statement: [inline({ Ref: 'B' })] } }],
      [{ PolicyName: 'p', PolicyDocument: { Statement: [inline(['arn', '*'])] } }], false],
    ['AWS::IAM::Role', 'Policies', [{ PolicyName: 'p', PolicyDocument: { Statement: [inline({ Ref: 'B' })] } }],
      [{ PolicyName: 'p', PolicyDocument: { Statement: [inline('arn')] } }], true],
    ['AWS::IAM::Role', 'Policies',
      [{ PolicyName: 'p', PolicyDocument: { Statement: [inline({ Ref: 'B' })] } }, { PolicyName: 'd', PolicyDocument: { Statement: [inline('*')] } }],
      [{ PolicyName: 'p', PolicyDocument: { Statement: [inline('arn')] } }, { PolicyName: 'd', PolicyDocument: { Statement: [inline('*', condition('x'))] } }], 'reports'],
    ['AWS::IAM::Role', 'Policies',
      [{ PolicyName: 'p', PolicyDocument: { Statement: [inline({ Ref: 'B' })] } }, { PolicyName: 'd', PolicyDocument: { Statement: [inline('*', { Action: ['a:x'] })] } }],
      [{ PolicyName: 'p', PolicyDocument: { Statement: [inline('arn')] } }, { PolicyName: 'd', PolicyDocument: { Statement: [inline('*', { Action: 'a:x' })] } }], true],
    ['AWS::IAM::Role', 'Policies', [{ 'Fn::If': ['C', { PolicyName: 'p' }, { Ref: 'AWS::NoValue' }] }],
      [{ PolicyName: 'p', PolicyDocument: { Statement: [inline('*')] } }], false],
    ['AWS::ECR::Repository', 'RepositoryPolicyText', { Statement: inline('*', condition({ Ref: 'T' })) },
      { Statement: inline('*') }, false],
    ['AWS::WAFv2::WebACL', 'Rules', [{ Name: 'r', Priority: 1, Statement: { IPSetReferenceStatement: { ARN: { Ref: 'S' } } } }],
      [{ Name: 'r', Priority: 1, Statement: { IPSetReferenceStatement: { ARN: 'arn', Extra: 'default' } } }], true],
    ['AWS::ECR::Repository', 'RepositoryPolicyText', { Ref: 'P' }, JSON.stringify({ Statement: [inline('*')] }), false],
  ])('a policy known by its shape: %s %s %j', async (resourceType, key, declared, live, takesAws) => {
    const read = { [key]: live, N: 1 };
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record({ [key]: declared, N: 1 }, { resourceType }),
      read,
      provider: provider(() => read),
    });
    if (takesAws === 'reports') expect(JSON.stringify(out.baseline)).not.toContain('SourceArn');
    else expect(out.baseline[key]).toEqual(takesAws ? live : declared);
  });

  it.each([
    ['AWS lacks', { MODE: 'dev' }, { MODE: 'prod' }],
    ['AWS holds', { MODE: 'dev', OLD: '***' }, { MODE: 'prod', OLD: '***' }],
  ])('compares the siblings of a removed secret member %s', async (_n, Variables, want) => {
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record(
        { Environment: { Variables: { MODE: 'prod' } } },
        { observedMaskedLeaves: [['Environment', 'Variables', 'OLD']] }
      ),
      read: { Environment: { Variables } },
      provider: provider(() => ({ Environment: { Variables } })),
    });
    expect(out.baseline).toEqual({ Environment: { Variables: want } });
  });

  it('compares nothing beside a removed secret member whose block AWS returned elsewhere', async () => {
    const read = { Environment: { Mode: 'dev', Other: { OLD: 'value' } } };
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record({ Environment: { Mode: 'prod' } }, { observedMaskedLeaves: [['Environment', 'Variables', 'OLD']] }),
      read,
      provider: provider(() => read),
    });
    expect(out.baseline).toEqual(read);
  });

  it('pairs a long list of bare references', async () => {
    const read = { L: Array.from({ length: 400 }, (_, i) => `g${i}`) };
    const started = performance.now();
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record({ L: read.L.map((_, i) => ({ Ref: `G${i}` })) }),
      read,
      provider: provider(() => read),
    });
    expect(out.baseline).toEqual(read);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('pairs a long list of alike items without repeating the work per item', async () => {
    const rules = (group: (i: number) => unknown) =>
      Array.from({ length: 400 }, (_, i) => ({ Port: 443, Group: group(i) }));
    const read = { L: rules((i) => `g${i}`) };
    const started = performance.now();
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record({ L: rules((i) => ({ Ref: `G${i}` })) }),
      read,
      provider: provider(() => read),
    });
    expect(out.baseline).toEqual(read);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it("a document the template submits without `Version` keeps the service's 2008-10-17", async () => {
    const declared = { Statement: [{ Effect: 'Allow', Action: 'sqs:SendMessage', Resource: '*' }] };
    const live = { Version: '2008-10-17', Statement: [{ Effect: 'Allow', Action: 'sqs:*', Resource: '*' }] };
    const queuePolicy = (extra: Partial<ResourceState> = {}) =>
      record({ PolicyDocument: declared, Queues: ['q'] }, { resourceType: 'AWS::SQS::QueuePolicy', ...extra });
    const read = { PolicyDocument: live, Queues: ['q'] };
    const out = await baselineHoldingExpected({ logicalId: ID, record: queuePolicy(), read, provider: provider(() => read) });
    expect(out.seeded).toEqual(['PolicyDocument']);
    const seeded = queuePolicy({ observedProperties: out.baseline });
    expect(await driftPaths(seeded, read)).not.toEqual([]);
    // Once AWS holds the template's statements again (with its own Version), clean.
    expect(await driftPaths(seeded, { PolicyDocument: { ...declared, Version: '2008-10-17' }, Queues: ['q'] })).toEqual([]);
  });

  it.each([
    ['ResourcePolicy', (d: unknown) => ({ PolicyDocument: d })],
    [
      'StreamSpecification',
      (d: unknown) => ({ StreamViewType: 'KEYS_ONLY', ResourcePolicy: { PolicyDocument: d } }),
    ],
  ])('a document nested in %s is seeded whole, with the Version AWS adds', async (key, hold) => {
    const statement = { Effect: 'Deny', Principal: '*', Action: 'dynamodb:GetItem', Resource: '*' };
    const declared = { [key]: hold({ Statement: statement }) };
    const live = (extra: Record<string, unknown>) => ({
      [key]: hold({ Version: '2008-10-17', Statement: [{ ...statement, ...extra }] }),
    });
    const table = (extra: Partial<ResourceState> = {}) =>
      record(declared, { resourceType: 'AWS::DynamoDB::Table', ...extra });
    const read = live({ Condition: { Bool: { 'aws:SecureTransport': 'false' } } });
    const out = await baselineHoldingExpected({ logicalId: ID, record: table(), read, provider: provider(() => read) });
    expect(out.seeded).toEqual([key]);
    const seeded = table({ observedProperties: out.baseline });
    expect(await driftPaths(seeded, read)).not.toEqual([]);
    expect(await driftPaths(seeded, live({}))).toEqual([]);
  });

  it('EFS adds its own ARN as `Resource` to a statement without one; any other is drift', async () => {
    const statement = { Effect: 'Deny', Principal: '*', Action: 'elasticfilesystem:ClientMount' };
    const fs = record({ FileSystemPolicy: { Statement: [statement] } }, { resourceType: 'AWS::EFS::FileSystem', physicalId: 'fs-0a' });
    const held = (id: string) => ({
      FileSystemPolicy: {
        Version: '2008-10-17',
        Statement: [{ ...statement, Resource: `arn:aws:elasticfilesystem:us-east-1:123456789012:file-system/${id}` }],
      },
    });
    const template = (live: Record<string, unknown>) =>
      computeDriftChanges({ resource: fs, logicalId: ID, provider: provider(() => live), comparisonBaseline: fs.properties, aws: live, againstTemplate: true, resolvePrincipalUniqueId: async () => undefined });
    expect(await template(held('fs-0a'))).toEqual([]);
    expect(await template(held('fs-0b'))).not.toEqual([]);
    const observed = { ...fs, observedProperties: held('fs-0a') };
    expect(await driftPaths(observed, held('fs-0a'))).toEqual([]);
    const role = (aws: unknown) => ({ ...statement, Principal: { AWS: aws } });
    const unresolved = {
      ...fs,
      properties: { FileSystemPolicy: { Statement: [role({ 'Fn::GetAtt': ['Role', 'Arn'] })] } },
    };
    const own = held('fs-0a').FileSystemPolicy.Statement[0]!.Resource;
    const read = {
      FileSystemPolicy: {
        Version: '2008-10-17',
        Statement: [{ ...role('arn:aws:iam::123456789012:role/r'), Resource: own }],
      },
    };
    const first = await baselineHoldingExpected({ logicalId: ID, record: unresolved, read, provider: provider(() => read) });
    expect(await driftPaths({ ...unresolved, observedProperties: first.baseline }, read)).toEqual([]);
    const elsewhere = { ...unresolved, physicalId: 'fs-0b' };
    const foreign = await baselineHoldingExpected({ logicalId: ID, record: elsewhere, read, provider: provider(() => read) });
    expect(foreign.seeded).toEqual(['FileSystemPolicy']);
  });

  it('leaves a key it never seeds: unsettled, an accepted create-only drop, a read-model omission', async () => {
    const out = await baselineHoldingExpected({
      logicalId: ID,
      record: record(
        { A: 1, B: 1, C: 1, D: 1 },
        {
          unsettledProperties: ['A'],
          acceptedCreateOnlyDrops: ['B'],
          ccReadModelOmittedKeys: ['C'],
        }
      ),
      read: { A: 2, B: 2, D: 2 },
      provider: provider(() => ({})),
    });
    expect(out.seeded).toEqual(['D']);
    expect(out.baseline).toEqual({ A: 2, B: 2, D: 1 });
  });
});

describe('B: a rollback in-place revert AWS reported applied but did not take', () => {
  const restored = record({ VisibilityTimeout: 60 }, { observedProperties: { VisibilityTimeout: 60, QueueArn: 'arn' } });
  const notTaken = { VisibilityTimeout: 90, QueueArn: 'arn' };
  const refresh = (p: ResourceProvider, warn = vi.fn(), extra: Record<string, unknown> = {}) =>
    withRefreshedObservedBaseline(structuredClone(restored), {
      provider: p,
      op: { logicalId: ID, resourceType: TYPE, properties: { VisibilityTimeout: 90 } },
      desiredProps: { VisibilityTimeout: 60 },
      restored,
      stateResources: { [ID]: record({ VisibilityTimeout: 90 }) },
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (t) => t,
      logger: { debug: () => {}, warn },
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
      ...extra,
    });

  it('keeps the restored value at the key, warns by name, and drift reports it', async () => {
    const warn = vi.fn();
    const out = await refresh(provider(() => notTaken), warn);
    expect(out.observedProperties).toEqual({ VisibilityTimeout: 60, QueueArn: 'arn' });
    expect(await driftPaths(out, notTaken)).toEqual(['VisibilityTimeout']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('VisibilityTimeout');
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/\b90\b/);
  });

  it('a revert AWS took installs the read and warns nothing', async () => {
    const warn = vi.fn();
    const taken = { VisibilityTimeout: 60, QueueArn: 'arn-new' };
    const out = await refresh(provider(() => taken), warn);
    expect(out.observedProperties).toEqual(taken);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a key AWS is still changing and a --no-wait replay hold the restored value without a warning; a re-created record takes the read', async () => {
    const warn = vi.fn();
    const held = { ...notTaken, VisibilityTimeout: 60 };
    const moving = provider(() => notTaken, {
      unsettledInTransition: async () => new Set(['VisibilityTimeout']),
    } as Partial<ResourceProvider>);
    expect((await refresh(moving, warn)).observedProperties).toEqual(held);
    process.env['CDKD_NO_WAIT'] = 'true';
    expect((await refresh(provider(() => notTaken), warn)).observedProperties).toEqual(held);
    delete process.env['CDKD_NO_WAIT'];
    expect(warn).not.toHaveBeenCalled();
    expect((await refresh(provider(() => notTaken), vi.fn(), { recreated: true })).observedProperties).toEqual(
      notTaken
    );
  });

  it.each([
    ['the same resource', 'q', 'arn-accepted'],
    ['another resource', 'q-other', 'arn'],
  ])('takes the newer snapshot only of %s', async (_label, physicalId, QueueArn) => {
    const properties = { VisibilityTimeout: 60, QueueArn: 'arn' };
    const restored = { ...record(properties, { observedProperties: properties }), physicalId: 'q' };
    const accepted = { VisibilityTimeout: 90, QueueArn: 'arn-accepted' };
    const forward = { VisibilityTimeout: 90, QueueArn: 'arn' };
    const out = await withRefreshedObservedBaseline(restored, {
      provider: provider(() => ({ VisibilityTimeout: 60, QueueArn: 'arn-outside' })),
      op: { logicalId: ID, resourceType: TYPE, properties: forward },
      desiredProps: properties,
      restored,
      stateResources: { [ID]: { ...record(forward, { observedProperties: accepted }), physicalId } },
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (t) => t,
      logger: { debug: () => {} },
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
    });
    expect(out.observedProperties).toEqual({ VisibilityTimeout: 60, QueueArn });
  });

  it('a journal record without a snapshot is compared with the template alone, as a deploy does', async () => {
    const noProof = record({ VisibilityTimeout: 60 });
    const out = await withRefreshedObservedBaseline(
      { ...structuredClone(noProof), observedProperties: { VisibilityTimeout: 90 } },
      {
        provider: provider(() => notTaken),
        op: { logicalId: ID, resourceType: TYPE, properties: { VisibilityTimeout: 90 } },
        desiredProps: { VisibilityTimeout: 60 },
        restored: noProof,
        stateResources: {},
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (t) => t,
        logger: { debug: () => {} },
        inScope: (fn) => fn(),
        capture: true,
        publicTokens: new Set(),
      }
    );
    expect(out.observedProperties).toEqual({ ...notTaken, VisibilityTimeout: 60 });
  });

  it('a key AWS is still changing and a settled one both hold the restored value; only the settled one is warned about', async () => {
    const both = record(
      { VisibilityTimeout: 60, DelaySeconds: 5 },
      { observedProperties: { VisibilityTimeout: 60, DelaySeconds: 5, QueueArn: 'arn' } }
    );
    const warn = vi.fn();
    const read = { VisibilityTimeout: 90, DelaySeconds: 9, QueueArn: 'arn' };
    const out = await withRefreshedObservedBaseline(structuredClone(both), {
      provider: provider(() => read, {
        unsettledInTransition: async () => new Set(['DelaySeconds']),
        getDriftReadbackKeys: () => ['VisibilityTimeout', 'DelaySeconds'],
      } as Partial<ResourceProvider>),
      op: { logicalId: ID, resourceType: TYPE, properties: { VisibilityTimeout: 90, DelaySeconds: 9 } },
      desiredProps: { VisibilityTimeout: 60, DelaySeconds: 5 },
      restored: both,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (t) => t,
      logger: { debug: () => {}, warn },
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
    });
    expect(out.observedProperties).toEqual({ VisibilityTimeout: 60, DelaySeconds: 5, QueueArn: 'arn' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('VisibilityTimeout');
    expect(String(warn.mock.calls[0]![0])).not.toContain('DelaySeconds');
  });

  it('a key the earlier baseline never held as recorded is unproven, and a key the revert did not send is left', async () => {
    const unprovable = record({ VisibilityTimeout: 60 }, { observedProperties: { VisibilityTimeout: 45 } });
    const after = (sent: number) => withRefreshedObservedBaseline(structuredClone(unprovable), {
      provider: provider(() => notTaken),
      op: { logicalId: ID, resourceType: TYPE, properties: { VisibilityTimeout: sent } },
      desiredProps: { VisibilityTimeout: 60 },
      restored: unprovable,
      stateResources: {},
      secrets: new Map(),
      noEcho: { substituted: [] },
      mask: (t) => t,
      logger: { debug: () => {} },
      inScope: (fn) => fn(),
      capture: true,
      publicTokens: new Set(),
    });
    expect((await after(75)).observedProperties).toEqual(notTaken);
    // The read holds exactly what the failed deploy sent, so it is stale (go-to-k/cdkd#9094).
    expect((await after(90)).observedProperties).toEqual({ ...notTaken, VisibilityTimeout: 60 });
    expect([...revertSentKeys({ A: 1, B: 2 }, [{ A: 1, B: 3 }, undefined])]).toEqual(['B']);
    expect([...revertSentKeys({ A: 1 }, [undefined])]).toEqual([]);
  });
});

describe('C / D: cdkd import', () => {
  async function importOne(rec: ResourceState, live: Record<string, unknown>, rebuilt: boolean, mode: 'reconcile-with-aws' | ReadonlySet<string>) {
    const warn = vi.fn();
    const state = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'App',
      region: 'us-east-1',
      resources: { [ID]: rec },
      outputs: {},
      lastModified: 0,
    };
    const p = provider(() => live);
    await captureObservedForImportedResources(
      state,
      { getProviderFor: () => ({ provider: p, provisionedBy: 'sdk' }) } as never,
      { debug: () => {}, info: () => {}, warn } as never,
      new ObservedBaselineRefusals(new Set()),
      new Set(rebuilt ? [ID] : []),
      mode
    );
    return { rec: state.resources[ID]!, warn };
  }

  it('C: a plain import keeps a create-only difference at the template, and drift reports it', async () => {
    createOnly.paths = [['QueueName']];
    const live = { QueueName: 'renamed', VisibilityTimeout: 61 };
    const { rec, warn } = await importOne(record({ QueueName: 'q1', VisibilityTimeout: 60 }), live, true, 'reconcile-with-aws');
    // A mutable difference goes to `properties` (diff shows it), the create-only one to the baseline.
    expect(rec.properties).toEqual({ QueueName: 'q1', VisibilityTimeout: 61 });
    expect(rec.observedProperties).toEqual({ QueueName: 'q1', VisibilityTimeout: 61 });
    expect(await driftPaths(rec, live)).toEqual(['QueueName']);
    expect(String(warn.mock.calls.flat().join('\n'))).toContain("'cdkd drift' reports QueueName.");
  });

  it('D: a kept record keeps its earlier verdict: an unaccepted change stays reported, an accepted one clean', async () => {
    const live = { VisibilityTimeout: 61 };
    const unaccepted = await importOne(
      record({ VisibilityTimeout: 60 }, { observedProperties: { VisibilityTimeout: 60 } }),
      live,
      false,
      'reconcile-with-aws'
    );
    expect(await driftPaths(unaccepted.rec, live)).toEqual(['VisibilityTimeout']);
    const accepted = await importOne(
      record({ VisibilityTimeout: 60 }, { observedProperties: { VisibilityTimeout: 61 } }),
      live,
      false,
      'reconcile-with-aws'
    );
    expect(accepted.rec.observedProperties).toEqual({ VisibilityTimeout: 61 });
    expect(await driftPaths(accepted.rec, live)).toEqual([]);
  });
});
