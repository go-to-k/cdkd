import { describe, expect, it } from 'vite-plus/test';
import {
  ADDRESS_IN_ID,
  refuseIdOfAnotherAddress,
} from '../../../src/cli/commands/import/address-in-id.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';

// go-to-k/cdkd#9034: a later update takes the parent from the template, so adopting a resource of
// another parent made the next deploy write to the template's one.
const AWS = 'us-east-1:123456789012';
const RULE = `arn:aws:events:${AWS}:rule`;
const PARTNER = 'aws.partner/example.com/acct/1';

interface Sample {
  /** An id that names the part `name`. */
  id: (name: string) => string;
  /** Other forms of that id. */
  alsoId?: (name: string) => string[];
  /** Two different parts, and every spelling the template can use for one. */
  names: readonly [string, string];
  spell: (name: string) => unknown[];
  /** The parent's physical id, for a `Ref` / `Fn::GetAtt`. */
  parentId?: (name: string) => string;
  /** Ids that do not name the part. */
  silent: readonly string[];
}

const fn = (name: string) => [
  name,
  `arn:aws:lambda:${AWS}:function:${name}`,
  `123456789012:function:${name}`,
  `arn:aws:lambda:${AWS}:function:${name}:live`,
];

const SAMPLES: Record<string, Record<string, Sample>> = {
  'AWS::Events::Rule': {
    EventBusName: {
      id: (bus) => (bus === 'default' ? `${RULE}/r` : `${RULE}/${bus}/r`),
      names: ['default', PARTNER],
      spell: (bus) => [
        bus,
        `arn:aws:events:${AWS}:event-bus/${bus}`,
        ...(bus === 'default' ? [undefined, ''] : []),
      ],
      parentId: (bus) => bus,
      silent: ['r'],
    },
    Name: { id: (name) => `${RULE}/${name}`, names: ['a', 'b'], spell: (n) => [n], silent: ['r'] },
  },
  'AWS::ECS::Service': {
    Cluster: {
      id: (cluster) => `arn:aws:ecs:${AWS}:service/${cluster}/svc`,
      names: ['default', 'mine'],
      spell: (cluster) => [
        cluster,
        `arn:aws:ecs:${AWS}:cluster/${cluster}`,
        ...(cluster === 'default' ? [undefined, ''] : []),
      ],
      parentId: (cluster) => cluster,
      alsoId: (cluster) => [`arn:aws:ecs:${AWS}:cluster/${cluster}|svc`],
      silent: [`arn:aws:ecs:${AWS}:service/svc`, 'svc'],
    },
  },
  'AWS::Lambda::EventInvokeConfig': {
    FunctionName: { id: (f) => `${f}|$LATEST`, names: ['a', 'b'], spell: fn, parentId: (f) => f, silent: [] },
    Qualifier: {
      id: (q) => `f|${q}`,
      names: ['4', '5'],
      spell: (q) => [q],
      parentId: (q) => `arn:aws:lambda:${AWS}:function:f:${q}`,
      silent: [],
    },
  },
  'AWS::Lambda::Permission': {
    FunctionName: {
      id: (f) => `arn:aws:lambda:${AWS}:function:${f}|sid`,
      names: ['a', 'b'],
      spell: (f) => fn(f).slice(0, 3),
      parentId: (f) => f,
      silent: ['sid'],
    },
  },
  'AWS::AppSync::GraphQLSchema': {
    ApiId: {
      id: (api) => `${api}GraphQLSchema`,
      names: ['abc1', 'abc2'],
      spell: (api) => [api],
      parentId: (api) => `arn:aws:appsync:${AWS}:apis/${api}`,
      silent: [],
    },
  },
  'AWS::Route53::RecordSet': {
    HostedZoneId: {
      id: (zone) => `${zone}|app.example.com|A`,
      names: ['ZPRIVATE', 'ZPUBLIC'],
      spell: (zone) => [zone, `/hostedzone/${zone}`],
      parentId: (zone) => zone,
      alsoId: (zone) => [`/hostedzone/${zone}|app.example.com.|A`],
      silent: ['app.example.com'],
    },
  },
  'AWS::S3::BucketPolicy': {
    Bucket: { id: (b) => b, names: ['bucket-a', 'bucket-b'], spell: (b) => [b], parentId: (b) => b, silent: ['Stack-Policy-1ABC'] },
  },
  'AWS::SQS::QueuePolicy': {
    Queues: {
      id: (q) => `https://sqs.us-east-1.amazonaws.com/123456789012/${q}`,
      names: ['a', 'b'],
      spell: (q) => [
        [`https://sqs.us-east-1.amazonaws.com/123456789012/${q}`],
        [`https://queue.amazonaws.com/123456789012/${q}`, 'https://sqs.us-east-1.amazonaws.com/123456789012/c'],
      ],
      parentId: (q) => `https://sqs.us-east-1.amazonaws.com/123456789012/${q}`,
      alsoId: (q) => [
        `https://sqs.us-east-1.amazonaws.com/123456789012/${q},https://sqs.us-east-1.amazonaws.com/123456789012/d`,
      ],
      silent: ['generated-name'],
    },
  },
  'AWS::SNS::TopicPolicy': {
    Topics: {
      id: (t) => `arn:aws:sns:${AWS}:${t}`,
      // An update resets a topic that only the id lists.
      alsoId: (t) => [`arn:aws:sns:${AWS}:dropped,arn:aws:sns:${AWS}:${t}`],
      names: ['a', 'b'],
      spell: (t) => [[`arn:aws:sns:${AWS}:${t}`, `arn:aws:sns:${AWS}:shared`]],
      silent: ['generated-name'],
    },
  },
  'AWS::EC2::SecurityGroupIngress': {
    GroupId: {
      id: (g) => `${g}|tcp|443|443`,
      names: ['sg-1', 'sg-2'],
      spell: (g) => [g],
      parentId: (g) => g,
      silent: ['sgr-1'],
    },
  },
};

const check = (
  resourceType: string,
  physicalId: string,
  property: string,
  declared: unknown,
  siblings: Record<string, { resourceType: string; physicalId: string }> = {},
  givenId = physicalId,
  conditions?: Record<string, boolean>
) => () =>
  refuseIdOfAnotherAddress({
    resourceType,
    givenId,
    physicalId,
    properties: declared === undefined ? {} : { [property]: declared },
    conditions,
    sibling: (id) => siblings[id],
  });

describe('an imported id against the address the template declares', () => {
  it('has a sample for every part of every type', () => {
    const parts = (table: Record<string, unknown>) =>
      Object.entries(table).map(([type, value]) => [
        type,
        Array.isArray(value) ? value.map((p: { property: string }) => p.property) : Object.keys(value as object),
      ]);
    expect(parts(SAMPLES)).toEqual(parts(ADDRESS_IN_ID));
  });

  for (const [type, parts] of Object.entries(SAMPLES)) {
    for (const [property, sample] of Object.entries(parts)) {
      const parentType = ADDRESS_IN_ID[type]!.find((p) => p.property === property)!.parentType;
      describe(`${type} ${property}`, () => {
        for (const actual of sample.names) {
          for (const declared of sample.names) {
            const same = actual === declared;
            const judge = (run: () => void): void => {
              if (same) expect(run).not.toThrow();
              else expect(run).toThrow(`names a resource with another ${property} than the template declares`);
            };
            for (const spelling of sample.spell(declared)) {
              it(`${same ? 'imports' : 'refuses'} ${actual} for ${JSON.stringify(spelling)}`, () => {
                for (const id of [sample.id(actual), ...(sample.alsoId?.(actual) ?? [])]) {
                  judge(check(type, id, property, spelling));
                  // The given id counts too, when the provider answers with the template's resource.
                  judge(check(type, sample.id(declared), property, spelling, {}, id));
                  const either = { 'Fn::If': ['Use', spelling ?? { Ref: 'AWS::NoValue' }, { Ref: 'Other' }] };
                  judge(check(type, id, property, either, {}, id, { Use: true }));
                  expect(check(type, id, property, either, {}, id, { Another: true })).not.toThrow();
                }
              });
            }
            if (parentType === undefined || sample.parentId === undefined) continue;
            it(`${same ? 'imports' : 'refuses'} ${actual} for a reference to ${declared}`, () => {
              const parent = { P: { resourceType: parentType, physicalId: sample.parentId!(declared) } };
              for (const read of [{ Ref: 'P' }, { 'Fn::GetAtt': ['P', 'Arn'] }, { 'Fn::GetAtt': 'P.Arn' }]) {
                const value = Array.isArray(sample.spell(declared)[0]) ? [read] : read;
                judge(check(type, sample.id(actual), property, value, parent));
              }
            });
          }
        }

        it('does not compare a value that is not known, or an id that does not name the part', () => {
          const [actual, other] = sample.names;
          const unknown: unknown[] = [
            '{{resolve:ssm:/app/name:1}}',
            '{{resolve:secretsmanager:x:SecretString:c}}',
            SECRET_MASK,
            { Ref: 'Missing' },
            { 'Fn::GetAtt': ['Maker', 'Name'] },
            { 'Fn::Join': ['', ['a', { Ref: 'Missing' }]] },
          ];
          const maker = { Maker: { resourceType: 'Custom::Maker', physicalId: other } };
          for (const value of unknown) {
            expect(check(type, sample.id(actual), property, value, maker)).not.toThrow();
            expect(check(type, sample.id(actual), property, [value], maker)).not.toThrow();
          }
          for (const id of sample.silent) {
            expect(check(type, id, property, sample.spell(other)[0])).not.toThrow();
          }
        });

        it('prints neither the id nor the declared value', () => {
          const [actual, other] = sample.names;
          let message = '';
          try {
            check(type, sample.id(actual), property, sample.spell(other)[0])();
          } catch (error) {
            message = (error as Error).message;
          }
          expect(message).not.toBe('');
          expect(message).not.toContain(sample.id(actual));
          for (const name of sample.names.filter((n) => n.length > 3 && n !== 'default')) expect(message).not.toContain(name);
        });
      });
    }
  }

  it('refuses a bare rule name, found on the default bus, while the bus is not known', () => {
    const args = ['AWS::Events::Rule', `${RULE}/r`, 'EventBusName', { Ref: 'Missing' }, {}] as const;
    expect(check(...args, 'r')).toThrow("Pass the resource's ARN");
    expect(check(...args)).not.toThrow();
  });

  it('reads a condition that leaves the bus out as the default bus', () => {
    const bus = { 'Fn::If': ['Custom', 'mine', { Ref: 'AWS::NoValue' }] };
    const run = (id: string, custom: boolean) =>
      check('AWS::Events::Rule', id, 'EventBusName', bus, {}, id, { Custom: custom });
    expect(run(`${RULE}/r`, false)).not.toThrow();
    expect(run(`${RULE}/mine/r`, true)).not.toThrow();
    expect(run(`${RULE}/r`, true)).toThrow('another EventBusName');
    expect(run(`${RULE}/mine/r`, false)).toThrow('another EventBusName');
  });

  it('reads a bare function name as $LATEST', () => {
    const type = 'AWS::Lambda::EventInvokeConfig';
    expect(check(type, 'f', 'Qualifier', '$LATEST')).not.toThrow();
    expect(check(type, 'f', 'Qualifier', 'live')).toThrow('another Qualifier');
    expect(check(type, 'f', 'FunctionName', 'g')).toThrow('another FunctionName');
  });

  it('keeps apart the aliases a permission is on, and the Regions a queue is in', () => {
    const type = 'AWS::Lambda::Permission';
    expect(check(type, 'f:blue|sid', 'FunctionName', 'f:green')).toThrow('another FunctionName');
    expect(check(type, 'f:blue|sid', 'FunctionName', 'f')).toThrow('another FunctionName');
    expect(check(type, 'f:blue|sid', 'FunctionName', `arn:aws:lambda:${AWS}:function:f:blue`)).not.toThrow();
    const queue = (region: string) => `https://sqs.${region}.amazonaws.com/123456789012/q`;
    expect(
      check('AWS::SQS::QueuePolicy', queue('us-east-1'), 'Queues', [queue('us-west-2')])
    ).toThrow('another Queues');
  });

  it('ignores a type outside the table', () => {
    expect(check('AWS::S3::Bucket', 'a', 'Bucket', 'b')).not.toThrow();
    expect(check('constructor', 'a', 'Bucket', 'b')).not.toThrow();
  });
});
