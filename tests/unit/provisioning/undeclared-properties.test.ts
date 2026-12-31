/**
 * Pre-flight undeclared top-level property check (issue #7573).
 *
 * The behaviors every case below varies:
 *
 * - On a type CloudFormation was measured to enforce, a top-level key the
 *   schema snapshot does not declare is a CANDIDATE; read-only keys are
 *   declared, intrinsic keys are not property names.
 * - `{ Ref: AWS::NoValue }`, and an `Fn::If` selecting one on this deploy, are
 *   ABSENT (measured); any other value is present.
 * - A candidate is refused only when the LIVE registry schema lacks it too;
 *   an unreadable live schema refuses nothing.
 * - `--prefer-sdk-route` exempts a key the SDK provider does not write, never
 *   one it writes.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const describeType = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/describe-type.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/describe-type.js')>()),
  describeTypeWithThrottleRetry: describeType,
}));

import {
  CFN_ACCEPTED_UNDECLARED,
  CFN_ENFORCED_UNDECLARED_TYPES,
  buildUndeclaredPropertiesMessage,
  confirmUndeclaredProperties,
  findUndeclaredProperties,
  liveRegistrySchemaProperties,
  parseSchemaPropertyNames,
  validateUndeclaredProperties,
} from '../../../src/provisioning/undeclared-properties.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { getPropertyCoverage } from '../../../src/provisioning/property-coverage.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const MP = 'AWS::IAM::ManagedPolicy';
const TOPIC = 'AWS::SNS::Topic';
const NO_VALUE = { Ref: 'AWS::NoValue' };
const DOC = { Version: '2012-10-17', Statement: [] };

/** A DescribeType answer whose schema declares `props`. */
function schemaOf(props: readonly string[]): { Schema: string } {
  return {
    Schema: JSON.stringify({ properties: Object.fromEntries(props.map((p) => [p, {}])) }),
  };
}

beforeEach(() => {
  describeType.mockReset();
});

describe('findUndeclaredProperties', () => {
  it('nominates a key the schema snapshot does not declare (ManagedPolicy Tags)', () => {
    expect(
      findUndeclaredProperties(MP, { PolicyDocument: DOC, Tags: [{ Key: 'a', Value: 'b' }] }, {})
    ).toEqual(['Tags']);
  });

  it('declared keys, read-only ones included, are never nominated', () => {
    expect(findUndeclaredProperties(MP, { PolicyDocument: DOC, PolicyArn: 'arn' }, {})).toEqual([]);
  });

  it('sorts several keys; an intrinsic VALUE is still present', () => {
    expect(findUndeclaredProperties(TOPIC, { Zeta: 1, Alpha: { Ref: 'X' } }, {})).toEqual([
      'Alpha',
      'Zeta',
    ]);
  });

  it('a Properties block that is not a plain object, or holds an intrinsic key, is skipped', () => {
    for (const bag of [
      undefined,
      null,
      'x',
      [],
      { 'Fn::If': ['C', { Bogus: 1 }, {}] },
      // A MIXED bag resolves as the intrinsic; its sibling keys are discarded.
      { 'Fn::If': ['C', {}, {}], Bogus: 1 },
      { Ref: 'P', Bogus: 1 },
    ]) {
      expect(findUndeclaredProperties(TOPIC, bag, {})).toEqual([]);
    }
  });

  it('AWS::NoValue, directly or through the selected Fn::If branch, is absent', () => {
    const ifBogus = { Bogus: { 'Fn::If': ['C', 'x', NO_VALUE] } };
    expect(findUndeclaredProperties(TOPIC, { Bogus: NO_VALUE }, {})).toEqual([]);
    expect(findUndeclaredProperties(TOPIC, ifBogus, { C: false })).toEqual([]);
    expect(findUndeclaredProperties(TOPIC, ifBogus, { C: true })).toEqual(['Bogus']);
    // A condition this deploy has no value for decides nothing: present.
    expect(findUndeclaredProperties(TOPIC, ifBogus, {})).toEqual(['Bogus']);
  });

  it('types not measured as enforced, custom resources and unknown types are never checked', () => {
    for (const type of [
      'AWS::Logs::LogGroup',
      'AWS::EC2::SecurityGroup',
      // Measured at execution NOT to refuse an undeclared top-level key (#7958).
      'AWS::EC2::SecurityGroupIngress',
      'AWS::ElasticLoadBalancingV2::Listener',
      'AWS::Route53::HostedZone',
      'AWS::WAFv2::WebACL',
      'AWS::CloudFormation::CustomResource',
      'Custom::Thing',
      'AWS::Nope::Nope',
    ]) {
      expect(findUndeclaredProperties(type, { CdkdBogus7573: 'x' }, {})).toEqual([]);
    }
  });

  it('types measured at execution to refuse an undeclared top-level key are checked (#7958)', () => {
    for (const type of [
      'AWS::ApiGateway::Method',
      'AWS::Budgets::Budget',
      'AWS::CloudFormation::Stack',
      'AWS::CloudFormation::WaitCondition',
      'AWS::CloudWatch::AnomalyDetector',
      'AWS::DocDB::DBCluster',
      'AWS::ECS::Service',
      'AWS::ECS::TaskDefinition',
      'AWS::EFS::AccessPoint',
      'AWS::EFS::FileSystem',
      'AWS::ElasticLoadBalancingV2::ListenerCertificate',
      'AWS::EMR::Cluster',
      'AWS::EMR::InstanceFleetConfig',
      'AWS::EMR::InstanceGroupConfig',
      'AWS::FSx::FileSystem',
      'AWS::GameLift::GameServerGroup',
      'AWS::IAM::AccessKey',
      'AWS::IAM::UserToGroupAddition',
      'AWS::KinesisFirehose::DeliveryStream',
      'AWS::KMS::Alias',
      'AWS::KMS::Key',
      'AWS::Lambda::EventSourceMapping',
      'AWS::RDS::DBProxy',
      'AWS::RDS::DBProxyTargetGroup',
      'AWS::Route53::RecordSetGroup',
      'AWS::StepFunctions::StateMachine',
    ]) {
      expect(findUndeclaredProperties(type, { CdkdBogus7958: 'x' }, {}), type).toEqual([
        'CdkdBogus7958',
      ]);
    }
  });

  it('keys CloudFormation was measured to accept are exempt, a sibling bogus key is not', () => {
    expect(
      findUndeclaredProperties(
        'AWS::Route53::RecordSet',
        { GeoProximityLocation: { AWSRegion: 'us-east-1' }, CdkdBogus7573: 'x' },
        {}
      )
    ).toEqual(['CdkdBogus7573']);
    expect(
      findUndeclaredProperties('AWS::ApiGatewayV2::Stage', { AccessPolicyId: 'x' }, {})
    ).toEqual([]);
  });

  it('--prefer-sdk-route exempts a key the provider does not write, never one it writes', () => {
    expect(
      findUndeclaredProperties(TOPIC, { Typo: 1 }, {}, new Set([`${TOPIC}:Typo`]))
    ).toEqual([]);
    // ManagedPolicy Tags is WRITTEN by the provider: the flag cannot leave it unwritten.
    expect(
      findUndeclaredProperties(MP, { Tags: [] }, {}, new Set([`${MP}:Tags`]))
    ).toEqual(['Tags']);
    // The token names one type: another type's token exempts nothing.
    expect(
      findUndeclaredProperties(TOPIC, { Typo: 1 }, {}, new Set(['AWS::SQS::Queue:Typo']))
    ).toEqual(['Typo']);
  });
});

describe('confirmUndeclaredProperties', () => {
  const candidate = (logicalId: string, resourceType: string, properties: string[]) => ({
    logicalId,
    resourceType,
    properties,
  });

  it('keeps what the live schema lacks, drops what AWS published after the snapshot', async () => {
    const reader = vi.fn(async () => new Set(['Tags']));
    expect(
      await confirmUndeclaredProperties(
        [candidate('A', MP, ['Tags', 'Bogus']), candidate('B', MP, ['Tags'])],
        reader
      )
    ).toEqual([candidate('A', MP, ['Bogus'])]);
    expect(reader).toHaveBeenCalledTimes(1); // one read per TYPE
  });

  it('an unreadable live schema refuses nothing for that type', async () => {
    const reader = vi.fn(async (type: string) => (type === MP ? undefined : new Set<string>()));
    expect(
      await confirmUndeclaredProperties(
        [candidate('A', MP, ['Tags']), candidate('T', TOPIC, ['Typo'])],
        reader
      )
    ).toEqual([candidate('T', TOPIC, ['Typo'])]);
  });
});

describe('validateUndeclaredProperties', () => {
  it('refuses with type, logical id, key, the CloudFormation parity and the daily refresh', async () => {
    const reader = vi.fn(async () => new Set(['PolicyDocument']));
    await expect(
      validateUndeclaredProperties(
        [
          { logicalId: 'Policy', resourceType: MP, properties: { PolicyDocument: DOC, Tags: [] } },
          { logicalId: 'Ok', resourceType: MP, properties: { PolicyDocument: DOC } },
        ],
        {},
        new Set(),
        reader
      )
    ).rejects.toThrow(
      buildUndeclaredPropertiesMessage([{ logicalId: 'Policy', resourceType: MP, properties: ['Tags'] }])
    );
    const message = buildUndeclaredPropertiesMessage([
      { logicalId: 'Policy', resourceType: MP, properties: ['Tags'] },
    ]);
    expect(message).toContain('Policy (AWS::IAM::ManagedPolicy): property Tags');
    expect(message).toContain('CloudFormation refuses the same template');
    expect(message).toContain('refreshed daily');
  });

  it('aggregates every refused resource into one error, plural keys included', async () => {
    const reader = vi.fn(async () => new Set<string>(['DisplayName']));
    await expect(
      validateUndeclaredProperties(
        [
          { logicalId: 'A', resourceType: TOPIC, properties: { Beta: 1, Alpha: 2 } },
          { logicalId: 'B', resourceType: TOPIC, properties: { Gamma: 3 } },
        ],
        {},
        new Set(),
        reader
      )
    ).rejects.toThrow(
      /A \(AWS::SNS::Topic\): properties Alpha, Beta\n {2}- B \(AWS::SNS::Topic\): property Gamma/
    );
  });

  it('makes no live read when nothing is nominated', async () => {
    const reader = vi.fn(async () => new Set<string>());
    await validateUndeclaredProperties(
      [{ logicalId: 'Policy', resourceType: MP, properties: { PolicyDocument: DOC } }],
      {},
      new Set(),
      reader
    );
    expect(reader).not.toHaveBeenCalled();
  });

  it('the default reader asks DescribeType and refuses only what its schema lacks', async () => {
    describeType.mockResolvedValue(schemaOf(['PolicyDocument', 'Description']));
    await expect(
      validateUndeclaredProperties(
        [{ logicalId: 'Policy', resourceType: MP, properties: { PolicyDocument: DOC, Tags: [] } }],
        {},
        new Set()
      )
    ).rejects.toThrow(/Policy \(AWS::IAM::ManagedPolicy\): property Tags/);
    expect(describeType).toHaveBeenCalledWith(MP);

    describeType.mockResolvedValue(schemaOf(['PolicyDocument', 'Tags']));
    await expect(
      validateUndeclaredProperties(
        [{ logicalId: 'Policy', resourceType: MP, properties: { PolicyDocument: DOC, Tags: [] } }],
        {},
        new Set()
      )
    ).resolves.toBeUndefined();
  });

  it('a failed or unparsable DescribeType refuses nothing', async () => {
    describeType.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    expect(await liveRegistrySchemaProperties(MP)).toBeUndefined();
    describeType.mockResolvedValue({ Schema: 'not json' });
    expect(await liveRegistrySchemaProperties(MP)).toBeUndefined();
    await expect(
      validateUndeclaredProperties(
        [{ logicalId: 'Policy', resourceType: MP, properties: { Tags: [] } }],
        {},
        new Set()
      )
    ).resolves.toBeUndefined();
  });
});

describe('parseSchemaPropertyNames', () => {
  it('reads the top-level properties keys only', () => {
    expect(parseSchemaPropertyNames(JSON.stringify({ properties: { A: {}, B: {} } }))).toEqual(
      new Set(['A', 'B'])
    );
    for (const body of [undefined, 'nope', '[]', '{}', JSON.stringify({ properties: [] })]) {
      expect(parseSchemaPropertyNames(body)).toBeUndefined();
    }
  });
});

describe('tables', () => {
  it('every enforced type has a schema property list, else it would be silently unchecked', () => {
    const missing = [...CFN_ENFORCED_UNDECLARED_TYPES].filter((t) => !TOP_LEVEL_PROPERTIES.has(t));
    expect(missing).toEqual([]);
  });

  it('an accepted key the snapshot gained is a stale exemption', () => {
    for (const [type, keys] of CFN_ACCEPTED_UNDECLARED) {
      for (const key of keys) expect(TOP_LEVEL_PROPERTIES.get(type)).not.toContain(key);
    }
  });

  /**
   * Keys an SDK provider WRITES on an enforced type although the schema lacks
   * them, each measured (us-east-1, 2026-12-02, #7573) as refused by a CREATE
   * change set with `Unsupported property`. A provider adding a new one fails
   * here: measure it, then list it (refused) or exempt it in
   * `CFN_ACCEPTED_UNDECLARED` (accepted).
   */
  const MEASURED_REFUSED_HANDLED: Record<string, readonly string[]> = {
    'AWS::AutoScaling::AutoScalingGroup': ['DefaultCooldown'],
    'AWS::BedrockAgentCore::Runtime': ['ClientToken'],
    'AWS::DynamoDB::GlobalTable': ['DeletionProtectionEnabled', 'TableClass'],
    'AWS::ElastiCache::SubnetGroup': ['CacheSubnetGroupDescription'],
    'AWS::Glue::Crawler': ['LineageConfiguration'],
    'AWS::Glue::Job': ['SourceControlDetails'],
    'AWS::IAM::ManagedPolicy': ['Tags'],
    'AWS::Neptune::DBInstance': ['DeletionProtection'],
    'AWS::S3Tables::Table': ['Format', 'Name'],
  };

  it('every provider-written key the schema lacks was measured', () => {
    const found: Record<string, string[]> = {};
    for (const type of CFN_ENFORCED_UNDECLARED_TYPES) {
      const handled = getPropertyCoverage(type)?.handled ?? new Set<string>();
      const keys = findUndeclaredProperties(
        type,
        Object.fromEntries([...handled].map((k) => [k, 'x'])),
        {}
      );
      if (keys.length > 0) found[type] = keys;
    }
    expect(found).toEqual(MEASURED_REFUSED_HANDLED);
  });
});

describe('deploy-flow threading', () => {
  it('validateAndBuildGraph refuses before the property report and the graph', async () => {
    describeType.mockResolvedValue(schemaOf(['PolicyDocument']));
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    vi.spyOn(registry, 'validateResourceTypes').mockImplementation(() => undefined);
    const report = vi.spyOn(registry, 'validateResourceProperties');
    const engine = {
      providerRegistry: registry,
      logger: { debug: vi.fn() },
      dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      options: {},
      noEchoRun: { noEchoConditions: { WithTags: true } as Record<string, boolean> },
    };
    const run = () =>
      validateAndBuildGraph(engine as never, {
        currentState: { resources: {} } as never,
        effectiveTemplate: {
          Resources: {
            Policy: {
              Type: MP,
              Properties: {
                PolicyDocument: DOC,
                Tags: { 'Fn::If': ['WithTags', [{ Key: 'a', Value: 'b' }], NO_VALUE] },
              },
            },
          },
        } as never,
      });
    await expect(run()).rejects.toThrow(/Policy \(AWS::IAM::ManagedPolicy\): property Tags/);
    expect(report).not.toHaveBeenCalled();
    expect(engine.dagBuilder.buildGraph).not.toHaveBeenCalled();

    // The same template with the condition false declares no Tags: it passes.
    engine.noEchoRun.noEchoConditions = { WithTags: false };
    await expect(run()).resolves.toBeDefined();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("validateAndBuildGraph hands the registry's --prefer-sdk-route set to the check", async () => {
    describeType.mockResolvedValue(schemaOf(['TopicName']));
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    vi.spyOn(registry, 'validateResourceTypes').mockImplementation(() => undefined);
    vi.spyOn(registry, 'validateResourceProperties').mockImplementation(() => undefined);
    const engine = {
      providerRegistry: registry,
      logger: { debug: vi.fn() },
      dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      options: {},
      noEchoRun: { noEchoConditions: {} as Record<string, boolean> },
    };
    const run = () =>
      validateAndBuildGraph(engine as never, {
        currentState: { resources: {} } as never,
        effectiveTemplate: {
          Resources: { T: { Type: TOPIC, Properties: { TopicName: 't', Typo: 1 } } },
        } as never,
      });
    await expect(run()).rejects.toThrow(/T \(AWS::SNS::Topic\): property Typo/);
    registry.allowUnsupportedProperties([`${TOPIC}:Typo`]);
    await expect(run()).resolves.toBeDefined();
  });
});
