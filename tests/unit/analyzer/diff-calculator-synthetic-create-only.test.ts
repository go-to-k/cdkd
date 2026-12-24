import { describe, it, expect, vi } from 'vite-plus/test';

/**
 * A promoted reader's create-only property on a type OUTSIDE the hand-written
 * `ReplacementRulesRegistry` gets the same CFn-schema createOnly fallback the
 * ordinary diff uses (go-to-k/cdkd#3803). Before, both synthetic sites asked
 * the registry alone, so such a property was classified in-place and a moved
 * value was sent to `update()`.
 *
 * `DescribeType` answers from the committed schema snapshot, with no write-only
 * properties, unless a case says otherwise: the fallback needs a SUCCESSFUL
 * write-only lookup, since an unknown write-only list raises no ceiling.
 */
const denied = (): Promise<never> =>
  Promise.reject(
    Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
      name: 'AccessDeniedException',
      $metadata: { httpStatusCode: 403, requestId: 'test-request-id' },
    })
  );
const throttled = (): Promise<never> =>
  Promise.reject(
    Object.assign(new Error('Rate exceeded'), {
      name: 'ThrottlingException',
      $metadata: { httpStatusCode: 400, requestId: 'test-request-id' },
    })
  );
const fromSnapshot = (command: { input?: { TypeName?: string } }): Promise<unknown> => {
  const paths = CREATE_ONLY_PATHS_SNAPSHOT.get(command.input?.TypeName ?? '');
  if (paths === undefined) return denied();
  return Promise.resolve({
    Schema: JSON.stringify({
      createOnlyProperties: paths.map((path) => `/properties/${path.join('/')}`),
      writeOnlyProperties: [],
    }),
  });
};
const mockCloudFormationSend = vi.fn(fromSnapshot);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { describeTypeRetryDelays } from '../../../src/provisioning/describe-type.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { PropertyChange, StackState } from '../../../src/types/state.js';

const baseState = (): StackState => ({
  version: 1,
  stackName: 'TestStack',
  resources: {},
  outputs: {},
  lastModified: 0,
});

/**
 * Resolves against the PERSISTED state, which is what the deploy's diff
 * context does: `Ref` -> physical id, `Fn::GetAtt` (both spellings, the string
 * one split on its FIRST dot like the real resolver) -> the recorded attribute,
 * `Fn::Join` -> its resolved parts joined. An unresolvable reference throws, so the diff keeps the raw intrinsic.
 */
const makeResolver =
  (state: StackState) =>
  async (value: unknown): Promise<unknown> => {
    const getAtt = (id: string, attr: string): unknown => {
      const attrValue = state.resources[id]?.attributes?.[attr];
      if (attrValue === undefined) throw new Error(`GetAtt ${id}.${attr} not found`);
      return attrValue;
    };
    const resolve = async (v: unknown): Promise<unknown> => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return Promise.all(v.map((item) => resolve(item)));
      const obj = v as Record<string, unknown>;
      if ('Ref' in obj && Object.keys(obj).length === 1) {
        const res = state.resources[obj['Ref'] as string];
        if (!res) throw new Error(`Ref ${String(obj['Ref'])} not found`);
        return res.physicalId;
      }
      if ('Fn::GetAtt' in obj && Object.keys(obj).length === 1) {
        const ga = obj['Fn::GetAtt'];
        if (typeof ga === 'string') {
          const dot = ga.indexOf('.');
          return getAtt(ga.slice(0, dot), ga.slice(dot + 1));
        }
        const [id, attr] = ga as [string, string];
        return getAtt(id, attr);
      }
      if ('Fn::Join' in obj && Object.keys(obj).length === 1) {
        const [separator, parts] = obj['Fn::Join'] as [string, unknown[]];
        return (await Promise.all(parts.map((part) => resolve(part)))).join(separator);
      }
      if ('Fn::Sub' in obj && Object.keys(obj).length === 1) {
        const [body] = obj['Fn::Sub'] as [string, Record<string, unknown>];
        return body.replace(/\$\{([^}.]+)\.([^}]+)\}/g, (_m, id: string, attr: string) =>
          String(getAtt(id, attr))
        );
      }
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(obj)) out[k] = await resolve(val);
      return out;
    };
    return resolve(value);
  };


const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:h';

function crState(): StackState {
  const state = baseState();
  state.resources['Cr'] = {
    physicalId: 'cr-1',
    resourceType: 'Custom::Thing',
    properties: { ServiceToken: TOKEN, Seed: 'a' },
    attributes: { Text: 'text-a' },
  };
  return state;
}

const cr = (seed: string): CloudFormationTemplate['Resources'][string] => ({
  Type: 'Custom::Thing',
  Properties: { ServiceToken: TOKEN, Seed: seed },
});

function changeOf(
  changes: Map<string, { propertyChanges?: PropertyChange[] }>,
  id: string,
  path: string
): PropertyChange | undefined {
  return changes.get(id)?.propertyChanges?.find((pc) => pc.path === path);
}

describe('DiffCalculator - a promoted reader outside the replacement registry (go-to-k/cdkd#3803)', () => {
  it('marks a create-only property of an in-place reader as a replacement ceiling', async () => {
    const state = crState();
    state.resources['Policy'] = {
      physicalId: 'arn:aws:iam::123456789012:policy/p',
      resourceType: 'AWS::IAM::ManagedPolicy',
      properties: { Description: 'text-a', PolicyDocument: { Statement: [] } },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        Cr: cr('b'),
        Policy: {
          Type: 'AWS::IAM::ManagedPolicy',
          Properties: {
            Description: { 'Fn::GetAtt': ['Cr', 'Text'] },
            PolicyDocument: { Statement: [] },
          },
        },
      },
    };

    const changes = await new DiffCalculator().calculateDiff(state, template, makeResolver(state));

    const pc = changeOf(changes, 'Policy', 'Description');
    expect(pc?.inPlacePropagated).toBe(true);
    expect(pc?.requiresReplacement).toBe(true);
  });

  it('leaves an updatable property of the same type in place (the control)', async () => {
    const state = crState();
    state.resources['Policy'] = {
      physicalId: 'arn:aws:iam::123456789012:policy/p',
      resourceType: 'AWS::IAM::ManagedPolicy',
      properties: { Description: 'fixed', PolicyDocument: { Statement: [{ Sid: 'text-a' }] } },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        Cr: cr('b'),
        Policy: {
          Type: 'AWS::IAM::ManagedPolicy',
          Properties: {
            Description: 'fixed',
            PolicyDocument: { Statement: [{ Sid: { 'Fn::GetAtt': ['Cr', 'Text'] } }] },
          },
        },
      },
    };

    const changes = await new DiffCalculator().calculateDiff(state, template, makeResolver(state));

    const pc = changeOf(changes, 'Policy', 'PolicyDocument');
    expect(pc?.inPlacePropagated).toBe(true);
    expect(pc?.requiresReplacement).toBe(false);
  });

  it('marks a create-only property of a replacement-propagated reader too', async () => {
    // `Up` is replaced (its create-only QueueName changed), and the reader's
    // create-only `Description` reads it.
    const state = baseState();
    state.resources['Up'] = {
      physicalId: 'https://sqs/q-1',
      resourceType: 'AWS::SQS::Queue',
      properties: { QueueName: 'q-1' },
      attributes: { Arn: 'arn:aws:sqs:us-east-1:123456789012:q-1' },
    };
    state.resources['Policy'] = {
      physicalId: 'arn:aws:iam::123456789012:policy/p',
      resourceType: 'AWS::IAM::ManagedPolicy',
      properties: {
        Description: 'arn:aws:sqs:us-east-1:123456789012:q-1',
        PolicyDocument: { Statement: [] },
      },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        Up: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q-2' } },
        Policy: {
          Type: 'AWS::IAM::ManagedPolicy',
          Properties: {
            Description: { 'Fn::GetAtt': ['Up', 'Arn'] },
            PolicyDocument: { Statement: [] },
          },
        },
      },
    };

    const changes = await new DiffCalculator().calculateDiff(state, template, makeResolver(state));

    const pc = changeOf(changes, 'Policy', 'Description');
    expect(pc?.replacementPropagated).toBe(true);
    expect(pc?.requiresReplacement).toBe(true);
  });

  it('still defers to a registry-classified property (registry first)', async () => {
    // The registry lists `AWS::IAM::Role.Path` as updatable while the schema
    // lists it create-only: the fallback fills gaps and never overrides a
    // deliberate classification, as in the ordinary diff.
    const state = crState();
    state.resources['Role'] = {
      physicalId: 'role',
      resourceType: 'AWS::IAM::Role',
      properties: { Path: 'text-a', AssumeRolePolicyDocument: { Statement: [] } },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        Cr: cr('b'),
        Role: {
          Type: 'AWS::IAM::Role',
          Properties: {
            Path: { 'Fn::GetAtt': ['Cr', 'Text'] },
            AssumeRolePolicyDocument: { Statement: [] },
          },
        },
      },
    };

    const changes = await new DiffCalculator().calculateDiff(state, template, makeResolver(state));

    const pc = changeOf(changes, 'Role', 'Path');
    expect(pc?.inPlacePropagated).toBe(true);
    expect(pc?.requiresReplacement).toBe(false);
  });

  describe('a WRITE-ONLY create-only property recorded masked raises no ceiling', () => {
    // AWS never returns a write-only property, so the deploy cannot compare a
    // NoEcho value there and never replaces for one. A value recorded plain is
    // compared once resolved, so it can replace (go-to-k/cdkd#9079). The schema
    // here is served by a successful DescribeType.
    const SIMPLE_AD = 'AWS::DirectoryService::SimpleAD';

    async function simpleAdDiff(password: string): Promise<Map<string, { propertyChanges?: PropertyChange[] }>> {
      mockCloudFormationSend.mockImplementation((command: { input?: { TypeName?: string } }) =>
        command.input?.TypeName === SIMPLE_AD
          ? Promise.resolve({
              Schema: JSON.stringify({
                createOnlyProperties: ['/properties/Password', '/properties/Name'],
                writeOnlyProperties: ['/properties/Password'],
              }),
            })
          : fromSnapshot(command)
      );
      try {
        const state = crState();
        state.resources['Cr']!.attributes = { Text: password };
        state.resources['Ad'] = {
          physicalId: 'd-1',
          resourceType: SIMPLE_AD,
          properties: { Password: password, Name: password, Size: 'Small' },
        };
        const template: CloudFormationTemplate = {
          Resources: {
            Cr: cr('b'),
            Ad: {
              Type: SIMPLE_AD,
              Properties: {
                Password: { 'Fn::GetAtt': ['Cr', 'Text'] },
                Name: { 'Fn::GetAtt': ['Cr', 'Text'] },
                Size: 'Small',
              },
            },
          },
        };
        return await new DiffCalculator().calculateDiff(state, template, makeResolver(state));
      } finally {
        mockCloudFormationSend.mockImplementation(fromSnapshot);
      }
    }

    it('keeps the write-only Password in place, and still ceilings the readable Name (the control)', async () => {
      const changes = await simpleAdDiff('***');

      const password = changeOf(changes, 'Ad', 'Password');
      expect(password?.inPlacePropagated).toBe(true);
      expect(password?.requiresReplacement).toBe(false);
      expect(changeOf(changes, 'Ad', 'Name')?.requiresReplacement).toBe(true);
    });

    it('ceilings one recorded in plain text, which the deploy does compare', async () => {
      const changes = await simpleAdDiff('text-a');
      expect(changeOf(changes, 'Ad', 'Password')?.requiresReplacement).toBe(true);
    });
  });

  describe('a write-only create-only REFERENCE the registry names (go-to-k/cdkd#4689)', () => {
    // The live ListenerRule schema lists `ListenerArn` as create-only AND
    // write-only. AWS deletes a listener's rules with it, so a rule reading a
    // replaced listener must be replaced, not updated in place (NotFound).
    const RULE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
    const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
    const LB = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
    const OLD_LISTENER = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/a/1/old';

    const liveSchema = (command: { input?: { TypeName?: string } }): Promise<unknown> => {
      const type = command.input?.TypeName;
      if (type === RULE) {
        return Promise.resolve({
          Schema: JSON.stringify({
            createOnlyProperties: ['/properties/ListenerArn'],
            writeOnlyProperties: [
              '/properties/Actions/*/AuthenticateOidcConfig/ClientSecret',
              '/properties/ListenerArn',
            ],
          }),
        });
      }
      if (type === LISTENER) {
        return Promise.resolve({
          Schema: JSON.stringify({
            createOnlyProperties: ['/properties/LoadBalancerArn'],
            writeOnlyProperties: ['/properties/DefaultActions/*/AuthenticateOidcConfig/ClientSecret'],
          }),
        });
      }
      if (type === LB) {
        return Promise.resolve({
          Schema: JSON.stringify({
            createOnlyProperties: ['/properties/Name', '/properties/Type', '/properties/Scheme'],
            writeOnlyProperties: ['/properties/EnableCapacityReservationProvisionStabilize'],
          }),
        });
      }
      return fromSnapshot(command);
    };

    function listenerState(): StackState {
      const state = baseState();
      state.resources['Lb'] = {
        physicalId: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/a/1',
        resourceType: LB,
        properties: { Name: 'lb-a', Type: 'application' },
        attributes: {},
      };
      state.resources['Listener'] = {
        physicalId: OLD_LISTENER,
        resourceType: LISTENER,
        properties: {
          LoadBalancerArn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/a/1',
          Port: 80,
          Protocol: 'HTTP',
        },
        attributes: { ListenerArn: OLD_LISTENER },
      };
      state.resources['Rule'] = {
        physicalId: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener-rule/app/a/1/old/r',
        resourceType: RULE,
        properties: {
          ListenerArn: OLD_LISTENER,
          Priority: 10,
          Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/health'] } }],
          Actions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
        },
        attributes: {},
      };
      return state;
    }

    function listenerTemplate(lbName: string): CloudFormationTemplate {
      return {
        Resources: {
          Lb: { Type: LB, Properties: { Name: lbName, Type: 'application' } },
          Listener: {
            Type: LISTENER,
            Properties: { LoadBalancerArn: { Ref: 'Lb' }, Port: 80, Protocol: 'HTTP' },
          },
          Rule: {
            Type: RULE,
            Properties: {
              ListenerArn: { Ref: 'Listener' },
              Priority: 10,
              Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/health'] } }],
              Actions: [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }],
            },
          },
        },
      };
    }

    async function diffWithLiveSchema(
      lbName: string,
      forced: ReadonlySet<string> | undefined,
      schema: typeof liveSchema = liveSchema
    ): Promise<Map<string, { changeType?: string; propertyChanges?: PropertyChange[] }>> {
      clearCreateOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();
      mockCloudFormationSend.mockImplementation(schema);
      try {
        const state = listenerState();
        return await new DiffCalculator().calculateDiff(
          state,
          listenerTemplate(lbName),
          makeResolver(state),
          undefined,
          undefined,
          undefined,
          undefined,
          forced
        );
      } finally {
        mockCloudFormationSend.mockImplementation(fromSnapshot);
        clearCreateOnlyPropertiesCache();
        clearWriteOnlyPropertiesCache();
      }
    }

    it('replaces the rule of a --recreate-via-* listener', async () => {
      const changes = await diffWithLiveSchema('lb-a', new Set(['Listener']));

      expect(changes.get('Rule')?.changeType).toBe('UPDATE');
      const pc = changeOf(changes, 'Rule', 'ListenerArn');
      expect(pc?.replacementPropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(true);
    });

    it('replaces it with DescribeType denied for the rule: the registry, not the schema, decides', async () => {
      const changes = await diffWithLiveSchema('lb-a', new Set(['Listener']), (command) =>
        command.input?.TypeName === RULE ? denied() : liveSchema(command)
      );

      expect(changeOf(changes, 'Rule', 'ListenerArn')?.requiresReplacement).toBe(true);
    });

    it('replaces the rule of a listener replaced by its create-only LoadBalancerArn', async () => {
      // `Lb.Name` is create-only, so `Lb` is replaced; the listener reads it
      // through create-only `LoadBalancerArn` (not write-only) and is replaced
      // in turn; the rule must follow.
      const changes = await diffWithLiveSchema('lb-b', undefined);

      expect(changeOf(changes, 'Listener', 'LoadBalancerArn')?.requiresReplacement).toBe(true);
      const pc = changeOf(changes, 'Rule', 'ListenerArn');
      expect(pc?.replacementPropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(true);
    });
  });

  describe('a write-only create-only PLAIN REFERENCE to a replaced resource (go-to-k/cdkd#4701)', () => {
    // Types the registry does not classify. The live schemas, trimmed to the
    // top-level keys these cases read.
    const SCALING_POLICY = 'AWS::ApplicationAutoScaling::ScalingPolicy';
    const SCALABLE_TARGET = 'AWS::ApplicationAutoScaling::ScalableTarget';
    const LOCATION_S3 = 'AWS::DataSync::LocationS3';
    const SIMPLE_AD = 'AWS::DirectoryService::SimpleAD';
    const FIREHOSE = 'AWS::KinesisFirehose::DeliveryStream';
    const LIVE: Readonly<Record<string, { createOnly: string[]; writeOnly: string[] }>> = {
      [SCALING_POLICY]: {
        createOnly: ['PolicyName', 'ScalingTargetId'],
        writeOnly: ['ScalingTargetId'],
      },
      [SCALABLE_TARGET]: {
        createOnly: ['ResourceId', 'ScalableDimension', 'ServiceNamespace'],
        writeOnly: ['RoleARN'],
      },
      [LOCATION_S3]: { createOnly: ['S3BucketArn', 'Subdirectory'], writeOnly: ['S3BucketArn'] },
      [SIMPLE_AD]: { createOnly: ['Password', 'Name'], writeOnly: ['Password'] },
      [FIREHOSE]: {
        createOnly: ['DeliveryStreamName', 'KinesisStreamSourceConfiguration'],
        writeOnly: ['KinesisStreamSourceConfiguration'],
      },
    };
    const liveSchema = (command: { input?: { TypeName?: string } }): Promise<unknown> => {
      const live = LIVE[command.input?.TypeName ?? ''];
      return live === undefined
        ? fromSnapshot(command)
        : Promise.resolve({
            Schema: JSON.stringify({
              createOnlyProperties: live.createOnly.map((key) => `/properties/${key}`),
              writeOnlyProperties: live.writeOnly.map((key) => `/properties/${key}`),
            }),
          });
    };

    async function diff(
      state: StackState,
      template: CloudFormationTemplate,
      forced?: ReadonlySet<string>,
      schema: (command: { input?: { TypeName?: string } }) => Promise<unknown> = liveSchema
    ): Promise<Map<string, { changeType?: string; propertyChanges?: PropertyChange[] }>> {
      clearCreateOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();
      mockCloudFormationSend.mockImplementation(schema);
      try {
        return await new DiffCalculator().calculateDiff(
          state,
          template,
          makeResolver(state),
          undefined,
          undefined,
          undefined,
          undefined,
          forced
        );
      } finally {
        mockCloudFormationSend.mockImplementation(fromSnapshot);
        clearCreateOnlyPropertiesCache();
        clearWriteOnlyPropertiesCache();
      }
    }

    const TARGET_ID = 'table/t-a|dynamodb:table:ReadCapacityUnits|dynamodb';
    function scalingState(): StackState {
      const state = baseState();
      state.resources['Target'] = {
        physicalId: TARGET_ID,
        resourceType: SCALABLE_TARGET,
        properties: {
          ResourceId: 'table/t-a',
          ScalableDimension: 'dynamodb:table:ReadCapacityUnits',
          ServiceNamespace: 'dynamodb',
          MinCapacity: 5,
          MaxCapacity: 10,
        },
        attributes: {},
      };
      state.resources['Policy'] = {
        physicalId: 'arn:aws:autoscaling:us-east-1:123456789012:scalingPolicy:x',
        resourceType: SCALING_POLICY,
        properties: { PolicyName: 'p', PolicyType: 'TargetTrackingScaling', ScalingTargetId: TARGET_ID },
        attributes: {},
      };
      return state;
    }
    function scalingTemplate(resourceId: string): CloudFormationTemplate {
      return {
        Resources: {
          Target: {
            Type: SCALABLE_TARGET,
            Properties: {
              ResourceId: resourceId,
              ScalableDimension: 'dynamodb:table:ReadCapacityUnits',
              ServiceNamespace: 'dynamodb',
              MinCapacity: 5,
              MaxCapacity: 10,
            },
          },
          Policy: {
            Type: SCALING_POLICY,
            Properties: {
              PolicyName: 'p',
              PolicyType: 'TargetTrackingScaling',
              ScalingTargetId: { Ref: 'Target' },
            },
          },
        },
      };
    }

    it('replaces a scaling policy whose target is replaced by a create-only change (Ref)', async () => {
      const changes = await diff(scalingState(), scalingTemplate('table/t-b'));

      expect(changeOf(changes, 'Target', 'ResourceId')?.requiresReplacement).toBe(true);
      const pc = changeOf(changes, 'Policy', 'ScalingTargetId');
      expect(pc?.replacementPropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(true);
    });

    it('replaces it for a --recreate-via-* target too', async () => {
      const changes = await diff(scalingState(), scalingTemplate('table/t-a'), new Set(['Target']));

      const pc = changeOf(changes, 'Policy', 'ScalingTargetId');
      expect(pc?.replacementPropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(true);
    });

    it('replaces it with the write-only list unknown: a plain Ref needs no write-only answer', async () => {
      // A type no snapshot carries, whose create-only lookup succeeds and
      // whose write-only lookup then fails: the write-only list is unknown.
      const READER = 'AWS::Cdkd8015::Reader';
      const readerAsked = { count: 0 };
      const schema = (command: { input?: { TypeName?: string } }): Promise<unknown> => {
        if (command.input?.TypeName !== READER) return denied();
        readerAsked.count += 1;
        return readerAsked.count === 1
          ? Promise.resolve({
              Schema: JSON.stringify({ createOnlyProperties: ['/properties/RestApiId'] }),
            })
          : denied();
      };
      const state = baseState();
      state.resources['Api'] = {
        physicalId: 'api-1',
        resourceType: 'AWS::ApiGateway::RestApi',
        properties: { Name: 'api' },
        attributes: { Password: 'api-1' },
      };
      state.resources['Plain'] = {
        physicalId: 'r-1',
        resourceType: READER,
        properties: { RestApiId: 'api-1' },
        attributes: {},
      };
      state.resources['Built'] = {
        physicalId: 'r-2',
        resourceType: READER,
        properties: { RestApiId: 'api-1' },
        attributes: {},
      };
      const changes = await diff(
        state,
        {
          Resources: {
            Api: { Type: 'AWS::ApiGateway::RestApi', Properties: { Name: 'api' } },
            Plain: { Type: READER, Properties: { RestApiId: { Ref: 'Api' } } },
            Built: {
              Type: READER,
              Properties: { RestApiId: { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Api', 'Password'] }]] } },
            },
          },
        },
        new Set(['Api']),
        schema
      );

      expect(readerAsked.count).toBeGreaterThanOrEqual(2);
      expect(changeOf(changes, 'Plain', 'RestApiId')?.requiresReplacement).toBe(true);
      // Built from a credential-named attribute (no public reference, #8609):
      // unknown write-only keeps it in place (#3803).
      const built = changeOf(changes, 'Built', 'RestApiId');
      expect(built?.replacementPropagated).toBe(true);
      expect(built?.requiresReplacement).toBe(false);
    });

    it('replaces a reader BUILT from the reference when DescribeType fails: the snapshot knows it is not write-only (#8015)', async () => {
      // DescribeType denied: the create-only AND write-only answers come from
      // the committed snapshots. On main the write-only one was "unknown", so
      // `Built` stayed an in-place update the same run shows as a replacement
      // when DescribeType answers.
      const state = baseState();
      state.resources['Api'] = {
        physicalId: 'api-1',
        resourceType: 'AWS::ApiGateway::RestApi',
        properties: { Name: 'api' },
        attributes: { Password: 'api-1' },
      };
      state.resources['Plain'] = {
        physicalId: 'dep-1',
        resourceType: 'AWS::ApiGateway::Deployment',
        properties: { RestApiId: 'api-1' },
        attributes: {},
      };
      state.resources['Built'] = {
        physicalId: 'dep-2',
        resourceType: 'AWS::ApiGateway::Deployment',
        properties: { RestApiId: 'api-1' },
        attributes: {},
      };
      const changes = await diff(
        state,
        {
          Resources: {
            Api: { Type: 'AWS::ApiGateway::RestApi', Properties: { Name: 'api' } },
            Plain: { Type: 'AWS::ApiGateway::Deployment', Properties: { RestApiId: { Ref: 'Api' } } },
            Built: {
              Type: 'AWS::ApiGateway::Deployment',
              Properties: { RestApiId: { 'Fn::Join': ['', [{ Ref: 'Api' }]] } },
            },
          },
        },
        new Set(['Api']),
        () => denied()
      );

      expect(changeOf(changes, 'Plain', 'RestApiId')?.requiresReplacement).toBe(true);
      const built = changeOf(changes, 'Built', 'RestApiId');
      expect(built?.replacementPropagated).toBe(true);
      expect(built?.requiresReplacement).toBe(true);
    });

    function bucketState(): StackState {
      const state = baseState();
      state.resources['Bucket'] = {
        physicalId: 'bucket-a',
        resourceType: 'AWS::S3::Bucket',
        properties: { BucketName: 'bucket-a' },
        attributes: { Arn: 'arn:aws:s3:::bucket-a' },
      };
      state.resources['Location'] = {
        physicalId: 'arn:aws:datasync:us-east-1:123456789012:location/loc-1',
        resourceType: LOCATION_S3,
        properties: {
          S3BucketArn: 'arn:aws:s3:::bucket-a',
          S3Config: { BucketAccessRoleArn: 'arn:role' },
        },
        attributes: {},
      };
      return state;
    }

    it('replaces a reader holding a Fn::GetAtt of the replaced resource, in either spelling', async () => {
      for (const getAtt of [{ 'Fn::GetAtt': ['Bucket', 'Arn'] }, { 'Fn::GetAtt': 'Bucket.Arn' }]) {
        const changes = await diff(bucketState(), {
          Resources: {
            Bucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'bucket-b' } },
            Location: {
              Type: LOCATION_S3,
              Properties: { S3BucketArn: getAtt, S3Config: { BucketAccessRoleArn: 'arn:role' } },
            },
          },
        });

        expect(changeOf(changes, 'Bucket', 'BucketName')?.requiresReplacement).toBe(true);
        const pc = changeOf(changes, 'Location', 'S3BucketArn');
        expect(pc?.replacementPropagated).toBe(true);
        expect(pc?.requiresReplacement).toBe(true);
      }
    });

    describe('a reference held as a MEMBER of a write-only create-only object (go-to-k/cdkd#8603)', () => {
      const STREAM_A = 'arn:aws:kinesis:us-east-1:123456789012:stream/s-a';
      const ROLE = 'arn:aws:iam::123456789012:role/fh';
      function firehoseState(): StackState {
        const state = baseState();
        state.resources['Stream'] = {
          physicalId: 's-a',
          resourceType: 'AWS::Kinesis::Stream',
          properties: { Name: 's-a', ShardCount: 1 },
          attributes: { Arn: STREAM_A },
        };
        state.resources['Role'] = {
          physicalId: 'fh',
          resourceType: 'AWS::IAM::Role',
          properties: { AssumeRolePolicyDocument: {} },
          attributes: { Arn: ROLE },
        };
        state.resources['Fh'] = {
          physicalId: 'fh-1',
          resourceType: FIREHOSE,
          properties: {
            DeliveryStreamType: 'KinesisStreamAsSource',
            KinesisStreamSourceConfiguration: { KinesisStreamARN: STREAM_A, RoleARN: ROLE },
          },
          attributes: {},
        };
        return state;
      }
      const template = (roleArn: unknown): CloudFormationTemplate => ({
        Resources: {
          Stream: { Type: 'AWS::Kinesis::Stream', Properties: { Name: 's-b', ShardCount: 1 } },
          Role: { Type: 'AWS::IAM::Role', Properties: { AssumeRolePolicyDocument: {} } },
          Fh: {
            Type: FIREHOSE,
            Properties: {
              DeliveryStreamType: 'KinesisStreamAsSource',
              KinesisStreamSourceConfiguration: {
                KinesisStreamARN: { 'Fn::GetAtt': ['Stream', 'Arn'] },
                RoleARN: roleArn,
              },
            },
          },
        },
      });

      it('replaces a delivery stream whose source stream is replaced', async () => {
        const changes = await diff(firehoseState(), template({ 'Fn::GetAtt': ['Role', 'Arn'] }));

        expect(changeOf(changes, 'Stream', 'Name')?.requiresReplacement).toBe(true);
        const pc = changeOf(changes, 'Fh', 'KinesisStreamSourceConfiguration');
        expect(pc?.replacementPropagated).toBe(true);
        expect(pc?.requiresReplacement).toBe(true);
      });

      it('replaces it when the member is a Fn::Join / Fn::Sub ARN of public parts (go-to-k/cdkd#8609)', async () => {
        for (const built of [
          { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Stream', 'Arn'] }]] },
          { 'Fn::Sub': ['${Stream.Arn}', {}] },
        ]) {
          const t = template({ 'Fn::GetAtt': ['Role', 'Arn'] });
          (
            t.Resources['Fh']!.Properties!['KinesisStreamSourceConfiguration'] as Record<string, unknown>
          )['KinesisStreamARN'] = built;
          const changes = await diff(firehoseState(), t);
          const pc = changeOf(changes, 'Fh', 'KinesisStreamSourceConfiguration');
          expect(pc?.replacementPropagated).toBe(true);
          expect(pc?.requiresReplacement).toBe(true);
        }
      });

      it('announces the visible move beside a credential member, for the deploy to compare', async () => {
        const state = firehoseState();
        state.resources['Role']!.attributes = { Arn: ROLE, Password: ROLE };
        const changes = await diff(
          state,
          template({ 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Role', 'Password'] }]] })
        );

        const pc = changeOf(changes, 'Fh', 'KinesisStreamSourceConfiguration');
        expect(pc?.replacementPropagated).toBe(true);
        expect(pc?.requiresReplacement).toBe(true);
        expect(pc?.nestedCreateOnlyCeiling).toBe(true);
      });
    });

    const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-1';
    // `password` / `name`: what the case's template values resolve to here, so
    // the diff compares them equal and each is in the plan only by promotion.
    function adState(password: string, name: string): StackState {
      const state = crState();
      state.resources['Secret'] = {
        physicalId: SECRET_ARN,
        resourceType: 'AWS::SecretsManager::Secret',
        properties: {},
        attributes: {},
      };
      state.resources['Ad'] = {
        physicalId: 'd-1',
        resourceType: SIMPLE_AD,
        properties: { Password: password, Name: name, Size: 'Small' },
        attributes: {},
      };
      return state;
    }

    it('keeps a write-only value BUILT from the reference in place (go-to-k/cdkd#3803 kept)', async () => {
      // A dynamic reference to a recreated secret resolves to a secret AWS
      // never returns there; the readable Name built the same way is the control.
      const built = (suffix: string): unknown => ({
        'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'Secret' }, suffix]],
      });
      const changes = await diff(
        adState(
          `{{resolve:secretsmanager:${SECRET_ARN}:SecretString:pw}}`,
          `{{resolve:secretsmanager:${SECRET_ARN}:SecretString:name}}`
        ),
        {
          Resources: {
            Cr: cr('a'),
            Secret: { Type: 'AWS::SecretsManager::Secret', Properties: {} },
            Ad: {
              Type: SIMPLE_AD,
              Properties: {
                Password: built(':SecretString:pw}}'),
                Name: built(':SecretString:name}}'),
                Size: 'Small',
              },
            },
          },
        },
        new Set(['Secret'])
      );

      const password = changeOf(changes, 'Ad', 'Password');
      expect(password?.replacementPropagated).toBe(true);
      expect(password?.requiresReplacement).toBe(false);
      expect(changeOf(changes, 'Ad', 'Name')?.requiresReplacement).toBe(true);
    });

    it('leaves a Fn::GetAtt of a replaced CUSTOM RESOURCE to the deploy comparison: its Data may be NoEcho', async () => {
      const changes = await diff(
        adState('text-a', 'text-a'),
        {
          Resources: {
            Cr: cr('a'),
            Ad: {
              Type: SIMPLE_AD,
              Properties: {
                Password: { 'Fn::GetAtt': ['Cr', 'Text'] },
                Name: { 'Fn::GetAtt': ['Cr', 'Text'] },
                Size: 'Small',
              },
            },
          },
        },
        new Set(['Cr'])
      );

      const password = changeOf(changes, 'Ad', 'Password');
      expect(password?.replacementPropagated).toBe(true);
      expect(password?.requiresReplacement).toBe(true);
      expect(password?.nestedCreateOnlyCeiling).toBe(true);
      expect(changeOf(changes, 'Ad', 'Name')?.requiresReplacement).toBe(true);
    });
  });

  it.each([
    ['denied', denied],
    ['throttled past its retries', throttled],
  ])('raises the ceiling when DescribeType is %s: both answers come from the snapshots (#8015)', async (_label, fail) => {
    // On main the write-only answer was "unknown" here, so no ceiling: an
    // in-place update the same run with DescribeType answering shows as a
    // replacement, and `--fail-on destructive` missed it.
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    describeTypeRetryDelays.sleep = async () => {};
    mockCloudFormationSend.mockImplementation(() => fail());
    try {
      const state = crState();
      state.resources['Policy'] = {
        physicalId: 'arn:aws:iam::123456789012:policy/p',
        resourceType: 'AWS::IAM::ManagedPolicy',
        properties: { Description: 'text-a', PolicyDocument: { Statement: [] } },
      };
      const changes = await new DiffCalculator().calculateDiff(
        state,
        {
          Resources: {
            Cr: cr('b'),
            Policy: {
              Type: 'AWS::IAM::ManagedPolicy',
              Properties: {
                Description: { 'Fn::GetAtt': ['Cr', 'Text'] },
                PolicyDocument: { Statement: [] },
              },
            },
          },
        },
        makeResolver(state)
      );
      const pc = changeOf(changes, 'Policy', 'Description');
      expect(pc?.inPlacePropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(true);
    } finally {
      mockCloudFormationSend.mockImplementation(fromSnapshot);
      delete describeTypeRetryDelays.sleep;
      clearWriteOnlyPropertiesCache();
      clearCreateOnlyPropertiesCache();
    }
  });

  describe('a NESTED createOnly path (AWS::Glue::Connection ConnectionInput.Name)', () => {
    // The engine lowers a ceiling by comparing the WHOLE top-level value with
    // the record, so a nested ceiling would stand whenever a mutable sibling
    // moved: a needless replacement. A nested path therefore raises none.
    async function glueDiff(input: Record<string, unknown>, recorded: Record<string, unknown>) {
      const state = crState();
      state.resources['Conn'] = {
        physicalId: 'conn',
        resourceType: 'AWS::Glue::Connection',
        properties: { CatalogId: '123456789012', ConnectionInput: recorded },
      };
      const template: CloudFormationTemplate = {
        Resources: {
          Cr: cr('b'),
          Conn: {
            Type: 'AWS::Glue::Connection',
            Properties: { CatalogId: '123456789012', ConnectionInput: input },
          },
        },
      };
      const changes = await new DiffCalculator().calculateDiff(
        state,
        template,
        makeResolver(state)
      );
      return changeOf(changes, 'Conn', 'ConnectionInput');
    }

    it('raises no ceiling when a stable intrinsic sits under the create-only sub-path', async () => {
      const pc = await glueDiff(
        {
          Name: { 'Fn::Sub': ['conn-x', {}] },
          Description: { 'Fn::GetAtt': ['Cr', 'Text'] },
          ConnectionType: 'JDBC',
        },
        { Name: 'conn-x', Description: 'text-a', ConnectionType: 'JDBC' }
      );
      expect(pc?.inPlacePropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(false);
    });

    it('raises a NESTED ceiling when the read itself sits under the sub-path (go-to-k/cdkd#8609)', async () => {
      const pc = await glueDiff(
        { Name: { 'Fn::GetAtt': ['Cr', 'Text'] }, ConnectionType: 'JDBC' },
        { Name: 'text-a', ConnectionType: 'JDBC' }
      );
      expect(pc?.inPlacePropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(true);
      expect(pc?.nestedCreateOnlyCeiling).toBe(true);
    });
  });

  describe('DescribeType is asked only for types a promotion can reach', () => {
    const typesAsked = (): string[] =>
      mockCloudFormationSend.mock.calls.map(
        (c) => ((c as unknown[])[0] as { input?: { TypeName?: string } }).input?.TypeName ?? '?'
      );

    function policyState(): StackState {
      const state = crState();
      state.resources['Policy'] = {
        physicalId: 'arn:aws:iam::123456789012:policy/p',
        resourceType: 'AWS::IAM::ManagedPolicy',
        properties: { Description: 'text-a', PolicyDocument: { Statement: [] } },
      };
      state.resources['Other'] = {
        physicalId: '/other',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Name: '/other', Type: 'String', Value: 'v1' },
      };
      return state;
    }
    const policy = {
      Type: 'AWS::IAM::ManagedPolicy',
      Properties: {
        Description: { 'Fn::GetAtt': ['Cr', 'Text'] },
        PolicyDocument: { Statement: [] },
      },
    };

    it('asks nothing on an unchanged stack', async () => {
      const state = policyState();
      mockCloudFormationSend.mockClear();
      // A cached answer would make the call count say nothing.
      clearCreateOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();

      await new DiffCalculator().calculateDiff(
        state,
        {
          Resources: {
            Cr: cr('a'),
            Policy: policy,
            Other: {
              Type: 'AWS::SSM::Parameter',
              Properties: { Name: '/other', Type: 'String', Value: 'v1' },
            },
          },
        },
        makeResolver(state)
      );

      expect(typesAsked()).not.toContain('AWS::IAM::ManagedPolicy');
    });

    it('does not ask for a reader no changed resource reaches', async () => {
      const state = policyState();
      mockCloudFormationSend.mockClear();
      // A cached answer would make the call count say nothing.
      clearCreateOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();

      await new DiffCalculator().calculateDiff(
        state,
        {
          Resources: {
            Cr: cr('a'),
            Policy: policy,
            Other: {
              Type: 'AWS::SSM::Parameter',
              Properties: { Name: '/other', Type: 'String', Value: 'v2' },
            },
          },
        },
        makeResolver(state)
      );

      expect(typesAsked()).not.toContain('AWS::IAM::ManagedPolicy');
    });

    it('asks for a reader TWO hops from the change, which the replacement cascade reaches', async () => {
      // Up is replaced; Mid's create-only TopicName reads it (a registry
      // replacement); Policy's Description reads Mid.
      const state = baseState();
      state.resources['Up'] = {
        physicalId: 'https://sqs/q-1',
        resourceType: 'AWS::SQS::Queue',
        properties: { QueueName: 'q-1' },
        attributes: { QueueName: 'q-1' },
      };
      state.resources['Mid'] = {
        physicalId: 'arn:aws:sns:us-east-1:123456789012:q-1',
        resourceType: 'AWS::SNS::Topic',
        properties: { TopicName: 'q-1' },
      };
      state.resources['Policy'] = {
        physicalId: 'arn:aws:iam::123456789012:policy/p',
        resourceType: 'AWS::IAM::ManagedPolicy',
        properties: {
          Description: 'arn:aws:sns:us-east-1:123456789012:q-1',
          PolicyDocument: { Statement: [] },
        },
      };
      mockCloudFormationSend.mockClear();
      // A cached answer would make the call count say nothing.
      clearCreateOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();

      const changes = await new DiffCalculator().calculateDiff(
        state,
        {
          Resources: {
            Up: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q-2' } },
            Mid: {
              Type: 'AWS::SNS::Topic',
              Properties: { TopicName: { 'Fn::GetAtt': ['Up', 'QueueName'] } },
            },
            Policy: {
              Type: 'AWS::IAM::ManagedPolicy',
              Properties: { Description: { Ref: 'Mid' }, PolicyDocument: { Statement: [] } },
            },
          },
        },
        makeResolver(state)
      );

      expect(typesAsked()).toContain('AWS::IAM::ManagedPolicy');
      expect(changeOf(changes, 'Policy', 'Description')?.requiresReplacement).toBe(true);
    });

    it('asks for, and ceilings, a reader of a FRESH parameter (the nested-child seed)', async () => {
      // A nested child's diff with nothing changed but a parameter carrying a
      // NoEcho value supplied in this deploy (go-to-k/cdkd#3717 arm 5).
      const state = baseState();
      state.resources['Policy'] = {
        physicalId: 'arn:aws:iam::123456789012:policy/p',
        resourceType: 'AWS::IAM::ManagedPolicy',
        properties: { Description: '***', PolicyDocument: { Statement: [] } },
      };
      const template = {
        Parameters: { Token: { Type: 'String' } },
        Resources: {
          Policy: {
            Type: 'AWS::IAM::ManagedPolicy',
            Properties: { Description: { Ref: 'Token' }, PolicyDocument: { Statement: [] } },
          },
        },
      } as unknown as CloudFormationTemplate;
      const resolve = async (v: unknown): Promise<unknown> => {
        const obj = v as Record<string, unknown> | null;
        if (obj && obj['Ref'] === 'Token') return '***';
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const out: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(obj)) out[k] = await resolve(val);
          return out;
        }
        return v;
      };
      mockCloudFormationSend.mockClear();
      // A cached answer would make the call count say nothing.
      clearCreateOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();

      const changes = await new DiffCalculator().calculateDiff(
        state,
        template,
        resolve,
        undefined,
        undefined,
        new Set(['Token'])
      );

      expect(typesAsked()).toContain('AWS::IAM::ManagedPolicy');
      const pc = changeOf(changes, 'Policy', 'Description');
      expect(pc?.inPlacePropagated).toBe(true);
      expect(pc?.requiresReplacement).toBe(true);
    });

    it('asks for a reader the updated custom resource reaches', async () => {
      const state = policyState();
      mockCloudFormationSend.mockClear();
      // A cached answer would make the call count say nothing.
      clearCreateOnlyPropertiesCache();
      clearWriteOnlyPropertiesCache();

      await new DiffCalculator().calculateDiff(
        state,
        { Resources: { Cr: cr('b'), Policy: policy } },
        makeResolver(state)
      );

      expect(typesAsked()).toContain('AWS::IAM::ManagedPolicy');
    });
  });
});

describe('DiffCalculator - an own change that also reads an attribute that may move (go-to-k/cdkd#6078)', () => {
  const paramState = (value: string): StackState => {
    const state = crState();
    state.resources['Param'] = {
      physicalId: '/x/p',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Name: '/x/p', Type: 'String', Value: value },
    };
    return state;
  };
  const paramTemplate = (seed: string): CloudFormationTemplate => ({
    Resources: {
      Cr: cr(seed),
      Param: {
        Type: 'AWS::SSM::Parameter',
        Properties: {
          Name: '/x/p',
          Type: 'String',
          Value: { 'Fn::Join': ['-', [{ 'Fn::GetAtt': ['Cr', 'Text'] }, '2']] },
        },
      },
    },
  });

  it('marks the own-change row, resolved against the pre-update attribute, newValueKnownAfterDeploy', async () => {
    const state = paramState('text-a-1');
    const changes = await new DiffCalculator().calculateDiff(
      state,
      paramTemplate('b'),
      makeResolver(state)
    );

    const rows = changes.get('Param')?.propertyChanges?.filter((pc) => pc.path === 'Value');
    expect(rows).toHaveLength(1);
    // Resolved against the custom resource's CURRENT `Text`, which its update may move.
    expect(rows?.[0]?.newValue).toBe('text-a-2');
    expect(rows?.[0]?.newValueKnownAfterDeploy).toBe(true);
    expect(rows?.[0]?.inPlacePropagated).toBeUndefined();
  });

  it('leaves the own-change row unmarked when the attribute it reads cannot move (the control)', async () => {
    const state = paramState('text-a-1');
    const changes = await new DiffCalculator().calculateDiff(
      state,
      paramTemplate('a'),
      makeResolver(state)
    );

    const pc = changeOf(changes, 'Param', 'Value');
    expect(pc?.newValue).toBe('text-a-2');
    expect(pc?.newValueKnownAfterDeploy).toBeUndefined();
  });
});
