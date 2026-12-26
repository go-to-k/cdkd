/**
 * go-to-k/cdkd#9340 (recurrence of #9284 / #9031 / #8789 / #6796): the permission
 * check dropped every row the plan added because a producer moves, so a rule or a
 * policy whose value the same deploy widens passed `--fail-on=broadening`.
 *
 * The invariant: the diff's verdict is the verdict over the values the deploy
 * writes. It is generated over the producer chain, the read's shape, the reader
 * and the values, and drives the whole walk (`buildDiffTree`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-cloudformation')>()),
  CloudFormationClient: vi.fn(() => ({
    send: async () => {
      throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
    },
  })),
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({
      Account: '123456789012',
      Arn: 'arn:aws:iam::123456789012:user/test',
    }),
    destroy: vi.fn(),
  })),
}));

import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { CrossStackPreview } from '../../../src/analyzer/cross-stack-preview.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { grantsBeyondPlan, namesResourceOfSameKind } from '../../../src/analyzer/moved-grants.js';
import { SecurityChanges } from '../../../src/analyzer/security-changes.js';
import { buildDiffTree, type DiffTreeNode } from '../../../src/cli/commands/diff-recursive.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Resources = Record<string, { Type: string; Properties: Bag; [key: string]: unknown }>;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdkd-9340-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const record = (resourceType: string, properties: Bag, attributes: Bag = {}): ResourceState => ({
  resourceType,
  physicalId: 'physical-id',
  properties,
  attributes,
});
const parameter = (Value: unknown) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value },
});
const parameterRecord = (Value: string) =>
  record('AWS::SSM::Parameter', { Type: 'String', Value }, { Type: 'String', Value });

async function walk(
  template: { Resources: Resources; Parameters?: Bag },
  resources: Record<string, Record<string, ResourceState>>,
  nestedTemplates: Record<string, string> = {}
): Promise<DiffTreeNode> {
  const backend = {
    listStacks: async () => [],
    getState: async (stackName: string) =>
      Object.hasOwn(resources, stackName)
        ? {
            state: {
              stackName,
              region: 'us-east-1',
              version: 16,
              lastModified: 0,
              outputs: {},
              resources: structuredClone(resources[stackName]),
            } as unknown as StackState,
            etag: 'e',
          }
        : null,
  } as unknown as S3StateBackend;
  return buildDiffTree({
    stackName: 'P',
    displayName: 'P',
    region: 'us-east-1',
    template: structuredClone(template) as unknown as CloudFormationTemplate,
    nestedTemplates,
    recursive: true,
    stateBackend: backend,
    diffCalculator: new DiffCalculator(),
    crossStackPreview: new CrossStackPreview(),
    cfnFallback: false,
    isNestedChild: false,
  });
}

const broadens = async (node: DiffTreeNode, allowance?: ChangeAllowance): Promise<boolean> =>
  (await node.securityDiff!(allowance)).broadening;

const sgRules = (cidr: unknown, Description = 'd'): Bag => ({
  GroupDescription: 'g',
  VpcId: 'vpc-1',
  SecurityGroupIngress: [
    { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: cidr, Description },
  ],
});
const sg = (cidr: unknown, description?: string) => ({
  Type: 'AWS::EC2::SecurityGroup',
  Properties: sgRules(cidr, description),
});
const sgRecord = (cidr: string) => record('AWS::EC2::SecurityGroup', sgRules(cidr));

const NARROW = '10.0.0.0/8';
const OPEN = '0.0.0.0/0';

describe('the permission check judges the value the deploy writes (#9340)', () => {
  const SHAPES: Record<string, (id: string) => unknown> = {
    getAtt: (id) => ({ 'Fn::GetAtt': [id, 'Value'] }),
    dotted: (id) => ({ 'Fn::GetAtt': `${id}.Value` }),
    sub: (id) => ({ 'Fn::Sub': `\${${id}.Value}` }),
    join: (id) => ({ 'Fn::Join': ['', [{ 'Fn::GetAtt': [id, 'Value'] }, '']] }),
    select: (id) => ({
      'Fn::Select': [0, { 'Fn::Split': [',', { 'Fn::GetAtt': [id, 'Value'] }] }],
    }),
  };
  const READERS: Record<string, { type: string; props: (value: unknown, edit: string) => Bag }> = {
    group: { type: 'AWS::EC2::SecurityGroup', props: (v, edit) => sgRules(v, edit) },
    ingress: {
      type: 'AWS::EC2::SecurityGroupIngress',
      props: (v, edit) => ({
        GroupId: 'sg-1',
        IpProtocol: 'tcp',
        FromPort: 22,
        ToPort: 22,
        CidrIp: v,
        Description: edit,
      }),
    },
    policy: {
      type: 'AWS::IAM::Policy',
      props: (v, edit) => ({
        PolicyName: edit,
        Roles: ['r'],
        PolicyDocument: {
          Statement: [
            {
              Effect: 'Allow',
              Action: 's3:GetObject',
              Resource: '*',
              Condition: { IpAddress: { 'aws:SourceIp': v } },
            },
          ],
        },
      }),
    },
    trust: {
      type: 'AWS::IAM::Role',
      props: (v, edit) => ({
        Description: edit,
        AssumeRolePolicyDocument: {
          Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: v } }],
        },
      }),
    },
  };

  it(
    'for every producer chain, read shape, reader and value',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            hops: fc.integer({ min: 1, max: 3 }),
            shapes: fc.array(fc.constantFrom(...Object.keys(SHAPES)), {
              minLength: 3,
              maxLength: 3,
            }),
            reader: fc.constantFrom(...Object.keys(READERS)),
            before: fc.constantFrom(NARROW, OPEN, '*', '10.1.0.0/16'),
            after: fc.constantFrom(NARROW, OPEN, '*', '10.1.0.0/16'),
            ownEdit: fc.boolean(),
            renamed: fc.boolean(),
            created: fc.boolean(),
            nested: fc.constantFrom('none', 'output', 'stored'),
          }),
          async ({ hops, shapes, reader, before, after, ownEdit, renamed, created, nested }) => {
            const { type, props } = READERS[reader]!;
            const Resources: Resources = {};
            const records: Record<string, ResourceState> = {};
            for (let i = 0; i < hops; i++) {
              const value = i === 0 ? after : SHAPES[shapes[i - 1]!]!(`P${i - 1}`);
              Resources[`P${i}`] = parameter(value);
              if (i === 0 && renamed) Resources['P0']!.Properties['Name'] = '/new';
              records[`P${i}`] = parameterRecord(before);
              if (i === 0 && renamed) records['P0']!.properties['Name'] = '/old';
            }
            if (created) {
              Resources['New'] = parameter(after);
              Resources['P0']!.Properties['Value'] = { 'Fn::GetAtt': ['New', 'Value'] };
            }
            let last = SHAPES[shapes[hops - 1]!]!(`P${hops - 1}`);
            const states: Record<string, Record<string, ResourceState>> = { P: records };
            const nestedTemplates: Record<string, string> = {};
            if (nested !== 'none') {
              const child = path.join(dir, `child-${nested}.json`);
              const stored = nested === 'stored';
              fs.writeFileSync(
                child,
                JSON.stringify({
                  Parameters: { In: { Type: 'String' } },
                  Resources: { K: parameter(stored ? { Ref: 'In' } : 'fixed') },
                  Outputs: {
                    Out: { Value: stored ? { 'Fn::GetAtt': ['K', 'Value'] } : { Ref: 'In' } },
                  },
                })
              );
              const row = (In: unknown) => ({ TemplateURL: 'https://example.com/t', Parameters: { In } });
              Resources['Kid'] = {
                Type: 'AWS::CloudFormation::Stack',
                Properties: row(last),
                Metadata: { 'aws:asset:path': child },
              };
              records['Kid'] = record('AWS::CloudFormation::Stack', row(before), {
                'Outputs.Out': before,
              });
              states['P~Kid'] = { K: parameterRecord(stored ? before : 'fixed') };
              nestedTemplates['Kid'] = child;
              last = { 'Fn::GetAtt': ['Kid', 'Outputs.Out'] };
            }
            Resources['Reader'] = { Type: type, Properties: props(last, ownEdit ? 'new' : 'old') };
            records['Reader'] = record(type, props(before, 'old'));
            const node = await walk({ Resources }, states, nestedTemplates);
            const as = (value: string, edit: string) => ({
              Resources: { Reader: { Type: type, Properties: props(value, edit) } },
            });
            const written = new SecurityChanges(
              as(before, 'old'),
              as(after, ownEdit ? 'new' : 'old')
            );
            expect(await broadens(node)).toBe(written.permissionsBroadened);
          }
        ),
        { numRuns: 250 }
      );
    },
    CONTENDED_CASE_TIMEOUT_MS
  );

  it('shows the new value, and --allow-change lets the row through', async () => {
    const node = await walk(
      { Resources: { C: parameter(OPEN), Sg: sg({ 'Fn::GetAtt': ['C', 'Value'] }) } },
      { P: { C: parameterRecord(NARROW), Sg: sgRecord(NARROW) } }
    );
    const shown = await node.securityDiff!();
    expect(shown.broadening).toBe(true);
    expect(shown.rendered).toContain('Everyone (IPv4)');
    const allowance = new ChangeAllowance(['broadening=AWS::EC2::SecurityGroup']);
    expect(await broadens(node, allowance)).toBe(false);
    expect((await node.checkChanges!(allowance, 'broadening')).allowed).toMatchObject([
      { logicalId: 'Sg' },
    ]);
  });

  it('fails closed on a value that moved to a secret reference, and prints none of it', async () => {
    const node = await walk(
      {
        Resources: {
          C: parameter('{{resolve:secretsmanager:cidr-9340}}'),
          Sg: sg({ 'Fn::GetAtt': ['C', 'Value'] }),
        },
      },
      { P: { C: parameterRecord(NARROW), Sg: sgRecord(NARROW) } }
    );
    const shown = await node.securityDiff!();
    expect(shown.broadening).toBe(true);
    expect(shown.rendered).toContain('masked');
    expect(shown.rendered).not.toContain('cidr-9340');
  });

  it('does not flag a resource whose id or ARN moves because it is replaced', async () => {
    const topic = (TopicName: string) => ({ Type: 'AWS::SNS::Topic', Properties: { TopicName } });
    const policy = (Resource: unknown): Bag => ({
      PolicyName: 'p',
      Roles: ['r'],
      PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'sns:Publish', Resource }] },
    });
    const arn = 'arn:aws:sns:us-east-1:123456789012:a';
    const node = await walk(
      {
        Resources: {
          T: topic('b'),
          Pol: { Type: 'AWS::IAM::Policy', Properties: policy({ Ref: 'T' }) },
        },
      },
      {
        P: {
          T: {
            ...record('AWS::SNS::Topic', { TopicName: 'a' }, { TopicArn: arn }),
            physicalId: arn,
          },
          Pol: record('AWS::IAM::Policy', policy(arn)),
        },
      }
    );
    expect(await broadens(node)).toBe(false);
  });

  it('does not flag a replaced resource read by its name', async () => {
    const topic = (TopicName: string) => ({ Type: 'AWS::SNS::Topic', Properties: { TopicName } });
    const policy = (Resource: unknown): Bag => ({
      PolicyName: 'p',
      Roles: ['r'],
      PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'sns:Publish', Resource }] },
    });
    const arn = 'arn:aws:sns:us-east-1:123456789012:a';
    const node = await walk(
      {
        Resources: {
          T: topic('b'),
          Pol: {
            Type: 'AWS::IAM::Policy',
            Properties: policy({ 'Fn::Sub': 'arn:aws:sns:us-east-1:123456789012:${T.TopicName}' }),
          },
        },
      },
      {
        P: {
          T: {
            ...record('AWS::SNS::Topic', { TopicName: 'a' }, { TopicName: 'a', TopicArn: arn }),
            physicalId: arn,
          },
          Pol: record('AWS::IAM::Policy', policy(arn)),
        },
      }
    );
    expect(await broadens(node)).toBe(false);
    expect((await node.securityDiff!()).notJudged).toBeUndefined();
  });

  it('names a permission only the deploy can judge', async () => {
    const node = await walk(
      {
        Resources: {
          Cr: { Type: 'Custom::Cidr', Properties: { ServiceToken: 't', Input: 'new' } },
          Sg: sg({ 'Fn::GetAtt': ['Cr', 'Cidr'] }),
        },
      },
      {
        P: {
          Cr: record('Custom::Cidr', { ServiceToken: 't', Input: 'old' }, { Cidr: NARROW }),
          Sg: sgRecord(NARROW),
        },
      }
    );
    expect(await node.securityDiff!()).toMatchObject({
      broadening: false,
      notJudged: ['Sg (AWS::EC2::SecurityGroup): SecurityGroupIngress'],
    });
    const allowed = await node.securityDiff!(
      new ChangeAllowance(['AWS::EC2::SecurityGroup#SecurityGroupIngress'])
    );
    expect(allowed.notJudged).toBeUndefined();
  });

  it.each([
    ['directly', 'plain-secret-9340', { Ref: 'S' }],
    ['through a resource', 'plain-secret-9340', { 'Fn::GetAtt': ['K', 'Value'] }],
    ['too short to mask', 'q7z', { 'Fn::GetAtt': ['K', 'Value'] }],
    ['unmasked in an old record', 'q7z', { 'Fn::Join': ['-', ['a', { 'Fn::GetAtt': ['K', 'Value'] }]] }],
  ])("never prints a nested stack's NoEcho value read %s", async (_name, secret, output) => {
    const child = path.join(dir, 'secret-child.json');
    fs.writeFileSync(
      child,
      JSON.stringify({
        Parameters: { S: { Type: 'String', NoEcho: true, Default: secret } },
        Resources: { K: parameter({ Ref: 'S' }) },
        Outputs: { Out: { Value: output } },
      })
    );
    const trust = (id: unknown): Bag => ({
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Effect: 'Allow',
            Action: 'sts:AssumeRole',
            Principal: { AWS: '*' },
            Condition: { StringEquals: { 'sts:ExternalId': id } },
          },
        ],
      },
    });
    const node = await walk(
      {
        Resources: {
          Kid: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'https://example.com/new' },
            Metadata: { 'aws:asset:path': child },
          },
          Role: {
            Type: 'AWS::IAM::Role',
            Properties: trust({ 'Fn::GetAtt': ['Kid', 'Outputs.Out'] }),
          },
        },
      },
      {
        P: {
          Kid: record(
            'AWS::CloudFormation::Stack',
            { TemplateURL: 'https://example.com/old' },
            { 'Outputs.Out': 'was-public' }
          ),
          Role: record('AWS::IAM::Role', trust('was-public')),
        },
        'P~Kid': { K: parameterRecord(_name.startsWith('unmasked') ? secret : 'was-public') },
      },
      { Kid: child }
    );
    const shown = await node.securityDiff!();
    expect(shown.broadening).toBe(true);
    expect(shown.rendered).toContain('masked');
    expect(JSON.stringify(shown)).not.toContain(secret);
  });

  describe('through a nested stack output', () => {
    const run = async (childValue: unknown, parentValue?: string) => {
      const child = path.join(dir, 'child.json');
      fs.writeFileSync(
        child,
        JSON.stringify({
          Parameters: { In: { Type: 'String', Default: NARROW } },
          Resources: { K: parameter(childValue) },
          Outputs: { Out: { Value: { 'Fn::GetAtt': ['K', 'Value'] } } },
        })
      );
      const row = (Parameters: Bag, v: string) => ({
        TemplateURL: `https://example.com/${v}.json`,
        Parameters,
      });
      return walk(
        {
          Resources: {
            Kid: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: row({ In: parentValue ?? NARROW }, 'new'),
              Metadata: { 'aws:asset:path': child },
            },
            Sg: sg({ 'Fn::GetAtt': ['Kid', 'Outputs.Out'] }),
          },
        },
        {
          P: {
            Kid: record('AWS::CloudFormation::Stack', row({ In: NARROW }, 'old'), {
              'Outputs.Out': NARROW,
            }),
            Sg: sgRecord(NARROW),
          },
          'P~Kid': { K: parameterRecord(NARROW) },
        },
        { Kid: child }
      );
    };

    it('flags a value the nested stack widens, itself or by its parameter', async () => {
      expect(await broadens(await run(OPEN))).toBe(true);
      expect(await broadens(await run({ Ref: 'In' }, OPEN))).toBe(true);
    });

    it('passes an unchanged or narrower one', async () => {
      expect(await broadens(await run(NARROW))).toBe(false);
      expect(await broadens(await run({ Ref: 'In' }))).toBe(false);
    });
  });
});

describe('what only the deploy knows', () => {
  const template = [
    { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp: { 'Fn::GetAtt': ['Cr', 'Cidr'] } },
  ];
  const rules = (CidrIp: string) => [{ IpProtocol: 'tcp', FromPort: 22, ToPort: 22, CidrIp }];
  const beyond = (resolved: string) =>
    grantsBeyondPlan(
      'AWS::EC2::SecurityGroup',
      { SecurityGroupIngress: rules(NARROW) },
      { SecurityGroupIngress: rules(resolved) },
      [
        {
          path: 'SecurityGroupIngress',
          template,
          judged: rules(NARROW),
          readsUnknown: (value) => JSON.stringify(value).includes('Cr'),
          namesOwnResource: () => false,
          mayWiden: true,
        },
      ]
    );

  it('names the property only when the value grants more than the plan judged', () => {
    expect(beyond(OPEN)).toEqual(['SecurityGroupIngress']);
    expect(beyond(NARROW)).toEqual([]);
  });

  it('asks nothing for a value the resource already holds', () => {
    expect(
      grantsBeyondPlan(
        'AWS::EC2::SecurityGroup',
        { SecurityGroupIngress: rules(OPEN) },
        { SecurityGroupIngress: rules(OPEN) },
        [
          {
            path: 'SecurityGroupIngress',
            template,
            judged: rules(NARROW),
            readsUnknown: (value) => JSON.stringify(value).includes('Cr'),
            namesOwnResource: () => false,
            mayWiden: true,
          },
        ]
      )
    ).toEqual([]);
  });

  it.each([
    ['arn:aws:execute-api:us-east-1:1:abcdefghij/*', 'arn:aws:execute-api:us-east-1:1:zyxw/*', true],
    ['reader-1A2B', 'reader-9Z8Y', true],
    ['reader', '*', false],
    ['arn:aws:sqs:us-east-1:1:a', 'arn:aws:sqs:us-east-1:1:b', true],
    ['arn:aws:iam::1:role/a', 'arn:aws:iam::1:role/b', true],
    ['arn:aws:s3:::a/*', 'arn:aws:s3:::b/*', true],
    ['sg-0123456789abcdef0', 'sg-0123456789abcdef1', true],
    ['arn:aws:iam::1:role/a', 'arn:aws:iam::2:role/a', false],
    ['arn:aws:iam::1:role/a', 'arn:aws:iam::1:root', false],
    ['arn:aws:s3:::a/x', 'arn:aws:s3:::a/*', false],
    ['arn:aws:sqs:us-east-1:1:a', '*', false],
    ['sg-0123456789abcdef0', 'pl-0123456789abcdef0', false],
    [NARROW, OPEN, false],
    ['111111111111', '222222222222', false],
  ])('%s -> %s is the same grant: %s', (before, after, same) => {
    expect(namesResourceOfSameKind(before, after)).toBe(same);
  });
});
