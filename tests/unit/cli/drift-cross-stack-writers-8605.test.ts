import { describe, it, expect, vi } from 'vite-plus/test';
import {
  createCrossStackWriterLoader,
  unreadableStacksFor,
  isWritableParentType,
  writerLabel,
  type WriterRecord,
} from '../../../src/deployment/cross-stack-writers.js';
import { injectiveKey } from '../../../src/state/record-keys.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import {
  SIBLING_WRITE_PAIRS,
  siblingOwnedRevertDesired,
  stripSiblingOwnedParentMembers,
} from '../../../src/provisioning/sibling-owned-members.js';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../src/provisioning/unreviewed-sibling-writers.generated.js';
import { withoutLostUndeclaredSgRules } from '../../../src/provisioning/sg-sibling-rules.js';
import {
  customWriterRevertRefusal,
  otherStackTypesNaming,
  stackResourceTypes,
  unreadableWriterRevertRefusal,
} from '../../../src/cli/commands/drift/revert-sibling.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8605: a writer recorded by ANOTHER stack of the state bucket
 * (an `AWS::IAM::Policy` on a role imported with `Role.fromRoleArn`, a
 * standalone ingress rule on another stack's group) owns its member exactly as
 * a same-stack sibling does, so `drift` does not report it on the parent and
 * `--revert` neither removes nor rewrites it.
 */

type Resources = Record<string, Record<string, unknown>>;
const stateOf = (resources: Resources) => ({ resources }) as unknown as StackState;

const ROLE = 'shared-role';
const GROUP = 'sg-0123456789abcdef0';
const policy = (name: string, resource = 'arn:aws:sqs:us-east-1:111111111111:q') => ({
  PolicyName: name,
  PolicyDocument: {
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Action: 'sqs:ReceiveMessage', Resource: resource }],
  },
});
const ownRule = { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '10.0.0.0/16' };
const peerRule = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, SourceSecurityGroupId: 'sg-peer' };
const rogueRule = { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: '0.0.0.0/0' };

/** Writer samples, one per sibling family the drift comparison consults. */
const WRITER_CASES: Array<{
  label: string;
  parentType: string;
  parentId: string;
  writer: WriterRecord;
  properties: Record<string, unknown>;
  baseline: Record<string, unknown>;
  aws: Record<string, unknown>;
}> = [
  {
    label: 'AWS::IAM::Policy on a role (inline Policies)',
    parentType: 'AWS::IAM::Role',
    parentId: ROLE,
    writer: {
      resourceType: 'AWS::IAM::Policy',
      physicalId: 'ImportedRolePolicy',
      properties: { ...policy('ImportedRolePolicy'), Roles: [ROLE] },
    },
    properties: { RoleName: ROLE },
    baseline: { RoleName: ROLE, Policies: [] },
    aws: { RoleName: ROLE, Policies: [policy('ImportedRolePolicy'), policy('Rogue')] },
  },
  {
    label: 'AWS::IAM::ManagedPolicy attached to a role (ManagedPolicyArns)',
    parentType: 'AWS::IAM::Role',
    parentId: ROLE,
    writer: {
      resourceType: 'AWS::IAM::ManagedPolicy',
      physicalId: 'arn:aws:iam::111111111111:policy/ConsManaged',
      properties: { Roles: [ROLE], PolicyDocument: policy('x').PolicyDocument },
    },
    properties: { RoleName: ROLE, ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    baseline: { RoleName: ROLE, ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
    aws: {
      RoleName: ROLE,
      ManagedPolicyArns: [
        'arn:aws:iam::111111111111:policy/ConsManaged',
        'arn:aws:iam::aws:policy/ReadOnlyAccess',
      ],
    },
  },
  {
    label: 'AWS::EC2::SecurityGroupIngress on a group (SecurityGroupIngress)',
    parentType: 'AWS::EC2::SecurityGroup',
    parentId: GROUP,
    writer: {
      resourceType: 'AWS::EC2::SecurityGroupIngress',
      physicalId: 'PeerIngress',
      properties: { GroupId: GROUP, ...peerRule },
    },
    properties: { SecurityGroupIngress: [ownRule] },
    baseline: { SecurityGroupIngress: [ownRule] },
    aws: { SecurityGroupIngress: [ownRule, peerRule, rogueRule] },
  },
  {
    label: 'AWS::SNS::Subscription on a topic (Subscription)',
    parentType: 'AWS::SNS::Topic',
    parentId: 'arn:aws:sns:us-east-1:111111111111:t',
    writer: {
      resourceType: 'AWS::SNS::Subscription',
      physicalId: 'sub-arn',
      properties: {
        TopicArn: 'arn:aws:sns:us-east-1:111111111111:t',
        Protocol: 'sqs',
        Endpoint: 'arn:aws:sqs:us-east-1:111111111111:q',
      },
    },
    properties: {},
    baseline: { Subscription: [] },
    aws: {
      Subscription: [
        { Protocol: 'sqs', Endpoint: 'arn:aws:sqs:us-east-1:111111111111:q' },
        { Protocol: 'email', Endpoint: 'evil@example.com' },
      ],
    },
  },
];

describe('createCrossStackWriterLoader', () => {
  const backend = (records: Record<string, unknown>) => ({
    getState: vi.fn(async (stack: string, region: string, _options?: { readOnly?: boolean }) => {
      const rec = records[`${region}/${stack}`];
      if (rec instanceof Error) throw rec;
      return rec === undefined ? null : { state: rec, etag: 'e' };
    }),
  });
  const role = { resourceType: 'AWS::IAM::Role', physicalId: ROLE, properties: {} };
  const writer = WRITER_CASES[0]!.writer;

  it('reads every other stack of the region once, keyed by stack, never this stack, and only IAM records of another region', async () => {
    const b = backend({
      'us-east-1/Cons': { resources: { Pol: writer } },
      'us-east-1/Other': { resources: { Q: { resourceType: 'AWS::SQS::Queue', properties: {} } } },
      'eu-west-1/Far': { resources: { Pol: writer, Sub: { resourceType: 'AWS::SNS::Subscription', properties: {} } } },
    });
    const load = createCrossStackWriterLoader(b as never, [
      { stackName: 'Prod', region: 'us-east-1' },
      { stackName: 'Cons', region: 'us-east-1' },
      { stackName: 'Other', region: 'us-east-1' },
      { stackName: 'Far', region: 'eu-west-1' },
      { stackName: 'Legacy' },
      // A legacy key left beside its stack's record in this region is not
      // named; one whose stack moved to another region is.
      { stackName: 'Other' },
      { stackName: 'Far' },
    ]);
    const out = await load('Prod', 'us-east-1', stateOf({ Role: role }));
    expect(Object.keys(out.siblings).sort()).toEqual([injectiveKey('Cons', 'Pol'), injectiveKey('Far (eu-west-1)', 'Pol'), injectiveKey('Other', 'Q')].sort());
    expect(out.siblings[injectiveKey('Cons', 'Pol')]).toMatchObject({ resourceType: 'AWS::IAM::Policy' });
    // The legacy record names no region, so it may be this one's: named.
    expect(out.unreadableWriterStacks).toEqual(['Far', 'Legacy']);
    await load('Prod2', 'us-east-1', stateOf({ Role: role }));
    const reads = b.getState.mock.calls.map(([s, r]) => `${r}/${s}`).sort();
    expect(reads).toEqual(['eu-west-1/Far', 'us-east-1/Cons', 'us-east-1/Other', 'us-east-1/Prod']);
    for (const call of b.getState.mock.calls) expect(call[2]).toEqual({ readOnly: true });
  });

  it('reads no other region for a stack with no global parent, and names an unreadable one apart', async () => {
    const b = backend({ 'us-east-1/Prod': { resources: {} } });
    const load = createCrossStackWriterLoader(
      { getState: (s: string, r: string) => (r === 'eu-west-1' ? Promise.reject(new Error('denied')) : b.getState(s, r)) } as never,
      [{ stackName: 'Prod', region: 'us-east-1' }, { stackName: 'Far', region: 'eu-west-1' }]
    );
    const topic = { resourceType: 'AWS::SNS::Topic', physicalId: 't', properties: {} };
    expect(await load('Prod', 'us-east-1', stateOf({ Topic: topic } as never))).toEqual({ siblings: {}, unreadableWriterStacks: [] });
    const writers = await load('Prod', 'us-east-1', stateOf({ Role: role }));
    expect(writers.unreadableWriterStacks).toEqual([]);
    expect(unreadableStacksFor(writers, 'AWS::IAM::Role')).toEqual(['Far (eu-west-1)']);
    expect(unreadableStacksFor(writers, 'AWS::SNS::Topic')).toEqual([]);
  });

  it('reads nothing for a stack holding no type a writer can write into', async () => {
    const b = backend({ 'us-east-1/Cons': { resources: { Pol: writer } } });
    const load = createCrossStackWriterLoader(b as never, [
      { stackName: 'Fn', region: 'us-east-1' },
      { stackName: 'Cons', region: 'us-east-1' },
    ]);
    const out = await load(
      'Fn',
      'us-east-1',
      stateOf({ Q: { resourceType: 'AWS::SQS::Queue', properties: {} } })
    );
    expect(out.siblings).toEqual({});
    expect(b.getState).not.toHaveBeenCalled();
  });

  it('names a stack whose record cannot be read (a throw or a malformed bag), never guessing its writers', async () => {
    const b = backend({
      'us-east-1/Broken': new Error('AccessDenied'),
      'us-east-1/Torn': { resources: ['not', 'a', 'map'] },
      'us-east-1/Cons': { resources: { Pol: writer, Bad: null } },
    });
    const load = createCrossStackWriterLoader(b as never, [
      { stackName: 'Broken', region: 'us-east-1' },
      { stackName: 'Torn', region: 'us-east-1' },
      { stackName: 'Cons', region: 'us-east-1' },
    ]);
    const out = await load('Prod', 'us-east-1', stateOf({ Role: role }));
    // `Cons` holds a damaged entry beside a readable writer: both are kept
    // apart, the readable writer used and the stack named.
    expect(out.unreadableWriterStacks).toEqual(['Broken', 'Cons', 'Torn']);
    expect(Object.keys(out.siblings)).toEqual([injectiveKey('Cons', 'Pol')]);
  });

  it('covers every parent type a recorded writer or an unreviewed writer can write into', () => {
    const parents = [
      ...SIBLING_WRITE_PAIRS.filter((p) => p.verdict !== 'none').map((p) => p.parent),
      ...UNREVIEWED_SIBLING_WRITERS.keys(),
    ];
    expect(parents.length).toBeGreaterThan(20);
    for (const parent of parents) expect(isWritableParentType(parent), parent).toBe(true);
    expect(isWritableParentType('AWS::SQS::Queue')).toBe(false);
  });
});

describe('a writer in another stack owns its member as a same-stack sibling does', () => {
  for (const c of WRITER_CASES) {
    it(`${c.label}: detection and revert answer the same in both placements`, () => {
      const parent = { resourceType: c.parentType, physicalId: c.parentId, properties: c.properties };
      const sameStack = buildReadCurrentStateContext(
        stateOf({ Parent: parent, Writer: c.writer as never }),
        'Parent'
      );
      const otherStack = buildReadCurrentStateContext(stateOf({ Parent: parent }), 'Parent', {
        'Cons/Writer': c.writer,
      });
      const alone = buildReadCurrentStateContext(stateOf({ Parent: parent }), 'Parent');
      const strip = (ctx: typeof alone) =>
        stripSiblingOwnedParentMembers(c.parentType, c.parentId, c.baseline, c.aws, c.properties, ctx);
      const desired = (ctx: typeof alone) =>
        siblingOwnedRevertDesired(c.parentType, c.parentId, c.baseline, c.aws, c.properties, ctx);
      expect(strip(otherStack)).toEqual(strip(sameStack));
      expect(desired(otherStack)).toEqual(desired(sameStack));
      // Without the writer the member is compared: the case is not vacuous.
      expect(strip(alone)).not.toEqual(strip(sameStack));
    });
  }

  it('a same-stack writer and another stack writer of the same logical id are both siblings', () => {
    const ctx = buildReadCurrentStateContext(
      stateOf({
        Parent: { resourceType: 'AWS::IAM::Role', physicalId: ROLE, properties: {} },
        Writer: WRITER_CASES[0]!.writer as never,
      }),
      'Parent',
      { [injectiveKey('Cons', 'Writer')]: WRITER_CASES[1]!.writer }
    );
    expect(Object.keys(ctx.siblings ?? {}).sort()).toEqual([injectiveKey('Cons', 'Writer'), 'Writer'].sort());
  });
});

describe('withoutLostUndeclaredSgRules', () => {
  const T = 'AWS::EC2::SecurityGroup';
  const stale = { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432, CidrIp: '10.1.0.0/16' };

  it('drops a recorded rule the template does not declare and AWS no longer holds', () => {
    const baseline = { SecurityGroupIngress: [ownRule, stale] };
    expect(
      withoutLostUndeclaredSgRules(T, baseline, { SecurityGroupIngress: [ownRule] }, {
        SecurityGroupIngress: [ownRule],
      })
    ).toEqual({ SecurityGroupIngress: [ownRule] });
  });

  it('keeps a declared rule AWS lost (revert restores it) and every rule AWS holds', () => {
    const baseline = { SecurityGroupIngress: [ownRule, stale] };
    const out = withoutLostUndeclaredSgRules(
      T,
      baseline,
      { SecurityGroupIngress: [stale] },
      { SecurityGroupIngress: [ownRule] }
    );
    expect(out).toBe(baseline);
  });

  it('drops nothing when a declared or live rule cannot be identified', () => {
    const baseline = { SecurityGroupIngress: [ownRule, stale] };
    const out = withoutLostUndeclaredSgRules(
      T,
      baseline,
      { SecurityGroupIngress: [ownRule] },
      { SecurityGroupIngress: [{ ...ownRule, FromPort: '***' }] }
    );
    expect(out).toBe(baseline);
  });

  it('applies to egress too and to no other type', () => {
    const egress = { IpProtocol: 'tcp', FromPort: 8080, ToPort: 8080, CidrIp: '10.0.0.0/8' };
    expect(
      withoutLostUndeclaredSgRules(T, { SecurityGroupEgress: [egress] }, { SecurityGroupEgress: [] }, {})
    ).toEqual({ SecurityGroupEgress: [] });
    const other = { SecurityGroupIngress: [stale] };
    expect(withoutLostUndeclaredSgRules('AWS::EC2::Instance', other, {}, {})).toBe(other);
  });
});

describe("the allow-all egress AWS creates stays compared (docs: 'A group whose template declares no SecurityGroupEgress')", () => {
  const T = 'AWS::EC2::SecurityGroup';
  it.each([
    ['IPv4, ports omitted as AWS reads them', { IpProtocol: '-1', CidrIp: '0.0.0.0/0' }],
    ['IPv4, ports -1', { IpProtocol: '-1', FromPort: -1, ToPort: -1, CidrIp: '0.0.0.0/0' }],
    ['IPv6', { IpProtocol: '-1', CidrIpv6: '::/0' }],
  ])('%s: kept while the template declares no egress list', (_l, rule) => {
    const baseline = { SecurityGroupEgress: [rule] };
    expect(withoutLostUndeclaredSgRules(T, baseline, { SecurityGroupEgress: [] }, {})).toBe(baseline);
  });

  it('kept while the template declares an EMPTY egress list (go-to-k/cdkd#8631)', () => {
    const baseline = { SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }] };
    expect(
      withoutLostUndeclaredSgRules(
        T,
        baseline,
        { SecurityGroupEgress: [] },
        { SecurityGroupEgress: [] }
      )
    ).toBe(baseline);
  });

  it('dropped like any undeclared rule once the template declares an egress rule', () => {
    const rule = { IpProtocol: '-1', CidrIp: '0.0.0.0/0' };
    const declared = { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' };
    expect(
      withoutLostUndeclaredSgRules(
        T,
        { SecurityGroupEgress: [rule, declared] },
        { SecurityGroupEgress: [declared] },
        { SecurityGroupEgress: [declared] }
      )
    ).toEqual({ SecurityGroupEgress: [declared] });
  });
});

describe('revert refusals see writers in other stacks', () => {
  const crossStackWriters = (siblings: Record<string, WriterRecord>, unreadable: string[] = []) => ({
    siblings,
    unreadableWriterStacks: unreadable,
  });

  it('otherStackTypesNaming counts only the other-stack records that contain the physical id', () => {
    const report = {
      state: stateOf({ R: { resourceType: 'AWS::IAM::Role', physicalId: ROLE, properties: {} } }),
      crossStackWriters: crossStackWriters({
        [injectiveKey('Cons', 'W')]: { resourceType: 'AWS::Lambda::Permission', properties: { Role: ROLE } },
        [injectiveKey('Cons', 'X')]: { resourceType: 'AWS::RDS::DBInstance', properties: { Name: 'other' } },
      }),
    };
    expect([...otherStackTypesNaming(report, 'R')]).toEqual(['AWS::Lambda::Permission']);
    expect([...stackResourceTypes(report)]).toEqual(['AWS::IAM::Role']);
    expect([...otherStackTypesNaming(report, 'Missing')]).toEqual([]);
  });

  it.each(['AWS::ApiGateway', 'AWS::ApiGatewayV2'])(
    'counts a %s Deployment as a writer of a stage only when it declares StageName (#9845)',
    (service) => {
      const resourceType = `${service}::Deployment`;
      const report = (properties: unknown) =>
        ({
          state: stateOf({
            R: { resourceType: `${service}::Stage`, physicalId: 'prod', properties: {} },
            D: { resourceType, properties },
          }),
          crossStackWriters: crossStackWriters({
            [injectiveKey('Cons', 'W')]: { resourceType, properties: { ...(properties as object), Description: 'prod' } },
          }),
        }) as Parameters<typeof stackResourceTypes>[0] & Parameters<typeof otherStackTypesNaming>[0];
      const writes = (properties: unknown) => stackResourceTypes(report(properties)).has(resourceType);
      expect([{ RestApiId: 'a' }, { StageName: 'prod' }, { StageName: '***' }, undefined].map(writes)).toEqual([
        false,
        true,
        true,
        true,
      ]);
      expect(otherStackTypesNaming(report({ RestApiId: 'a' }), 'R').has(resourceType)).toBe(false);
      const declared = report({ StageName: 'prod' });
      expect(otherStackTypesNaming(declared, 'R').has(resourceType)).toBe(true);
      // Either form of the id: only the same stage of the same API is the deployment's.
      const api = resourceType === 'AWS::ApiGateway::Deployment' ? 'RestApiId' : 'ApiId';
      const stage = declared.state.resources['R']!;
      stage.properties = { [api]: 'api1', StageName: 'prod' };
      stage.properties = { [api]: 'api1', StageName: '***' };
      expect(otherStackTypesNaming(declared, 'R').has(resourceType)).toBe(true);
      stage.properties = { [api]: 'api1', StageName: 'prod' };
      for (const [id, physicalId] of [['api1', 'prod'], ['api2', 'prod'], ['api1', 'api1|prod'], ['api2', 'api1|prod']] as const) {
        stage.physicalId = physicalId;
        declared.crossStackWriters!.siblings = {
          [injectiveKey('Cons', 'W')]: { resourceType, properties: { [api]: id, StageName: 'prod' } },
        };
        expect(otherStackTypesNaming(declared, 'R').has(resourceType)).toBe(id === 'api1');
      }
    }
  );

  it('refuses a writable type beside an unreadable stack, and only then', () => {
    const report = { crossStackWriters: crossStackWriters({}, ['Broken']) };
    expect(unreadableWriterRevertRefusal({ resourceType: 'AWS::IAM::Role' }, report)).toMatch(
      /could not be read/
    );
    expect(unreadableWriterRevertRefusal({ resourceType: 'AWS::SQS::Queue' }, report)).toBeUndefined();
    expect(
      unreadableWriterRevertRefusal({ resourceType: 'AWS::IAM::Role' }, { crossStackWriters: crossStackWriters({}) })
    ).toBeUndefined();
  });

  it('refuses an undeclared, unrecorded key while a custom resource of another stack names the resource', () => {
    const state = stateOf({
      B: {
        resourceType: 'AWS::S3::Bucket',
        physicalId: 'my-bucket',
        properties: {},
        observedProperties: {},
      },
    });
    const outcome = { logicalId: 'B', changes: [{ path: 'WebsiteConfiguration' }] } as never;
    const cr = (bucket: string): WriterRecord => ({
      resourceType: 'Custom::AWS',
      properties: { Create: JSON.stringify({ parameters: { Bucket: bucket } }) },
    });
    expect(
      customWriterRevertRefusal(outcome, { state, crossStackWriters: crossStackWriters({ 'C/Cr': cr('my-bucket') }) })
    ).toMatch(/in another stack names this resource/);
    expect(
      customWriterRevertRefusal(outcome, { state, crossStackWriters: crossStackWriters({ 'C/Cr': cr('other') }) })
    ).toBeUndefined();
    expect(customWriterRevertRefusal(outcome, { state })).toBeUndefined();
    // A masked value may name any resource: it counts (fails closed).
    expect(
      customWriterRevertRefusal(outcome, {
        state,
        crossStackWriters: crossStackWriters({
          [injectiveKey('C', 'Cr')]: { resourceType: 'Custom::AWS', properties: { Bucket: '***' } },
        }),
      })
    ).toMatch(/in another stack names this resource/);
  });
});

describe('writerLabel', () => {
  it('renders another stack writer as stack/id and keeps a logical id', () => {
    expect(writerLabel(injectiveKey('Cons', 'Target'))).toBe('Cons/Target');
    expect(writerLabel('Target')).toBe('Target');
    expect(writerLabel('[not json')).toBe('[not json');
  });
});

describe('other-stack writers naming the resource by a recorded attribute', () => {
  it('an ARN the record holds counts as well as the physical id', () => {
    const report = {
      state: stateOf({
        Q: {
          resourceType: 'AWS::SQS::Queue',
          physicalId: 'https://sqs.us-east-1.amazonaws.com/111111111111/q',
          attributes: { Arn: 'arn:aws:sqs:us-east-1:111111111111:q', VpcId: 'vpc-1' },
          properties: {},
        },
      }),
      crossStackWriters: {
        siblings: {
          [injectiveKey('Cons', 'P')]: {
            resourceType: 'AWS::SQS::QueuePolicy',
            properties: { Resource: 'arn:aws:sqs:us-east-1:111111111111:q' },
          },
        },
        unreadableWriterStacks: [],
      },
    };
    expect([...otherStackTypesNaming(report, 'Q')]).toEqual(['AWS::SQS::QueuePolicy']);
    // A non-ARN attribute names other resources too (a VPC): not this one.
    (report.crossStackWriters.siblings[injectiveKey('Cons', 'P')] as WriterRecord).properties = {
      VpcId: 'vpc-1',
    };
    expect([...otherStackTypesNaming(report, 'Q')]).toEqual([]);
  });
});

describe('the loader reads at most a bounded number of records at once', () => {
  it('never more than 8 in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const refs = Array.from({ length: 20 }, (_, i) => ({ stackName: `S${i}`, region: 'us-east-1' }));
    const load = createCrossStackWriterLoader(
      {
        getState: async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 1));
          inFlight--;
          return { state: { resources: {} }, etag: 'e' } as never;
        },
      } as never,
      refs
    );
    await load(
      'Prod',
      'us-east-1',
      stateOf({ R: { resourceType: 'AWS::IAM::Role', physicalId: ROLE, properties: {} } })
    );
    expect(peak).toBe(8);
  });
});

describe('other-stack writers naming the resource by a tail or behind a mask', () => {
  const report = (properties: Record<string, unknown>) => ({
    state: stateOf({
      R: {
        resourceType: 'AWS::IAM::Role',
        physicalId: 'arn:aws:iam::111111111111:role/shared-role',
        properties: {},
      },
    }),
    crossStackWriters: {
      siblings: { [injectiveKey('Cons', 'W')]: { resourceType: 'Custom::Writer', properties } },
      unreadableWriterStacks: [],
    },
  });
  it.each([
    ['the bare name of an ARN id', { Role: 'shared-role' }, ['Custom::Writer']],
    ['a masked value', { Role: '***' }, ['Custom::Writer']],
    ['a dynamic reference', { Role: '{{resolve:ssm:/x}}' }, ['Custom::Writer']],
    ['an unrelated name', { Role: 'other-role' }, []],
  ])('%s', (_l, properties, expected) => {
    expect([...otherStackTypesNaming(report(properties), 'R')]).toEqual(expected);
  });
});
