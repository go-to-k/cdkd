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
      silent: [`arn:aws:ecs:${AWS}:service/svc`, 'svc'],
    },
  },
  'AWS::Lambda::EventInvokeConfig': {
    FunctionName: { id: (f) => `${f}|$LATEST`, names: ['a', 'b'], spell: fn, parentId: (f) => f, silent: ['x'] },
    Qualifier: { id: (q) => `f|${q}`, names: ['$LATEST', 'live'], spell: (q) => [q], silent: ['x'] },
  },
  'AWS::Lambda::Permission': {
    FunctionName: {
      id: (f) => `arn:aws:lambda:${AWS}:function:${f}|sid`,
      names: ['a', 'b'],
      spell: fn,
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
      silent: ['app.example.com'],
    },
  },
  'AWS::S3::BucketPolicy': {
    Bucket: { id: (b) => b, names: ['bucket-a', 'bucket-b'], spell: (b) => [b], parentId: (b) => b, silent: [] },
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
      silent: ['generated-name'],
    },
  },
  'AWS::SNS::TopicPolicy': {
    Topics: {
      id: (t) => `arn:aws:sns:${AWS}:shared,arn:aws:sns:${AWS}:${t}`,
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
  givenId = physicalId
) => () =>
  refuseIdOfAnotherAddress({
    resourceType,
    givenId,
    physicalId,
    properties: declared === undefined ? {} : { [property]: declared },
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
                judge(check(type, sample.id(actual), property, spelling));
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
          for (const name of sample.names.filter((n) => n.length > 3)) expect(message).not.toContain(`'${name}'`);
        });
      });
    }
  }

  it('refuses a bare rule name, found on the default bus, while the bus is not known', () => {
    const args = ['AWS::Events::Rule', `${RULE}/r`, 'EventBusName', { Ref: 'Missing' }, {}] as const;
    expect(check(...args, 'r')).toThrow("Pass the resource's ARN");
    expect(check(...args)).not.toThrow();
  });

  it('ignores a type outside the table', () => {
    expect(check('AWS::S3::Bucket', 'a', 'Bucket', 'b')).not.toThrow();
    expect(check('constructor', 'a', 'Bucket', 'b')).not.toThrow();
  });
});
