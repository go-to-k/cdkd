import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import {
  EMULATOR_CC_APPLIED_TYPES,
  EMULATOR_CC_NOOP_TYPES,
  emulatorCcRouteWarnings,
  type EmulatorRoute,
} from '../../../src/provisioning/emulator-cc-noop-types.js';

/**
 * go-to-k/cdkd#8351: the measured table of types AWS Emulator's Cloud Control
 * stores without creating.
 */
describe('the measured emulator Cloud Control tables', () => {
  const { emulator } = loadProviderRegistries();
  const tables = { EMULATOR_CC_NOOP_TYPES, EMULATOR_CC_APPLIED_TYPES };

  it.each(Object.entries(tables))(
    '%s holds no type an SDK provider serves under --aws-emulator (remove the row when one lands)',
    (_name, table) => {
      const served = [...table.keys()].filter((type) => emulator.getProviderType(type) === 'sdk');
      expect(served).toEqual([]);
    }
  );

  it('puts no type in both tables', () => {
    expect([...EMULATOR_CC_NOOP_TYPES.keys()].filter((t) => EMULATOR_CC_APPLIED_TYPES.has(t))).toEqual([]);
  });

  it('names, per row, the read that decided it; the issue\'s rows are there', () => {
    for (const type of [
      'AWS::Redshift::Cluster',
      'AWS::Logs::MetricFilter',
      // go-to-k/cdkd#8391: the ELBv2 types still on Cloud Control there.
      'AWS::ElasticLoadBalancingV2::TrustStore',
      'AWS::ElasticLoadBalancingV2::TrustStoreRevocation',
    ]) {
      expect(EMULATOR_CC_NOOP_TYPES.has(type)).toBe(true);
    }
    for (const [type, evidence] of [...EMULATOR_CC_NOOP_TYPES, ...EMULATOR_CC_APPLIED_TYPES]) {
      expect(type).toMatch(/^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/);
      expect(evidence.trim()).not.toBe('');
    }
  });

  it('keeps the Secrets Manager, Lambda version / alias and listener rule types out: their emulator providers apply them (#8357, #8391)', () => {
    for (const type of [
      'AWS::ElasticLoadBalancingV2::ListenerRule',
      'AWS::Lambda::Alias',
      'AWS::Lambda::Version',
      'AWS::SecretsManager::ResourcePolicy',
      'AWS::SecretsManager::RotationSchedule',
      'AWS::SecretsManager::SecretTargetAttachment',
    ]) {
      expect(EMULATOR_CC_NOOP_TYPES.has(type)).toBe(false);
      expect(emulator.getProviderType(type)).toBe('sdk');
    }
  });
});

describe('emulatorCcRouteWarnings', () => {
  const resources = [
    { logicalId: 'FilterA', resourceType: 'AWS::Logs::SubscriptionFilter' },
    { logicalId: 'Queue', resourceType: 'AWS::SQS::Queue' },
    { logicalId: 'FilterB', resourceType: 'AWS::Logs::SubscriptionFilter' },
    { logicalId: 'Cluster', resourceType: 'AWS::Redshift::Cluster' },
    { logicalId: 'Stream', resourceType: 'AWS::Logs::LogStream' },
    { logicalId: 'Zeta', resourceType: 'AWS::Zeta::Thing' },
    { logicalId: 'Alpha', resourceType: 'AWS::Alpha::Thing' },
    { logicalId: 'Alpha2', resourceType: 'AWS::Alpha::Thing' },
    { logicalId: 'Custom', resourceType: 'Custom::Thing' },
    { logicalId: 'CDKMetadata', resourceType: 'AWS::CDK::Metadata' },
  ];
  const route = ({ resourceType: type }: { resourceType: string }): EmulatorRoute =>
    type === 'AWS::SQS::Queue' ? 'sdk' : type.startsWith('AWS::') ? 'cloud-control' : null;

  it('warns once per no-op type naming its resources, then once for every unverified type', () => {
    const lines = emulatorCcRouteWarnings(resources, route);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(
      /AWS::Logs::SubscriptionFilter without creating it.*FilterA, FilterB will be reported created but will not exist in the emulator/
    );
    expect(lines[1]).toMatch(/AWS::Redshift::Cluster.*Cluster will be reported created/);
    expect(lines[2]).toMatch(/not verified on AWS Emulator.*: AWS::Alpha::Thing, AWS::Zeta::Thing\./);
    const all = lines.join('\n');
    for (const quiet of ['SQS::Queue', 'LogStream', 'Custom::Thing', 'CDK::Metadata']) expect(all).not.toContain(quiet);
  });

  it('stays silent for a type an SDK provider serves, and prints no unverified line with none', () => {
    expect(
      emulatorCcRouteWarnings(resources.slice(0, 5), (r) =>
        r.resourceType === 'AWS::Logs::SubscriptionFilter' ? 'sdk' : route(r)
      )
    ).toEqual([expect.stringMatching(/AWS::Redshift::Cluster/)]);
  });
});

describe('the deploy pre-flight warns under --aws-emulator only, by each resource\'s route', () => {
  afterEach(() => setAwsEndpointOverrideSource(undefined));

  async function run(
    onEmulator: boolean
  ): Promise<{ warn: ReturnType<typeof vi.fn>; getProviderFor: ReturnType<typeof vi.spyOn> }> {
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    // Registered in emulator mode; the override this run sees is set after.
    const { emulator } = loadProviderRegistries();
    if (onEmulator) setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
    const getProviderFor = vi.spyOn(emulator, 'getProviderFor');
    const warn = vi.fn();
    const engine = {
      providerRegistry: Object.assign(emulator, {
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      }),
      logger: { debug: vi.fn(), warn },
      dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      options: {},
      noEchoRun: { noEchoConditions: undefined },
    };
    const rotation = { SecretId: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:s-AbCdEf' };
    await validateAndBuildGraph(engine as never, {
      currentState: {
        resources: {
          // Created through Cloud Control by an earlier release: stays there.
          OldRotation: { provisionedBy: 'cc-api', properties: rotation },
        },
      } as never,
      effectiveTemplate: {
        Resources: {
          Cluster: { Type: 'AWS::Redshift::Cluster' },
          Queue: { Type: 'AWS::SQS::Queue' },
          Rotation: { Type: 'AWS::SecretsManager::RotationSchedule', Properties: rotation },
          OldRotation: { Type: 'AWS::SecretsManager::RotationSchedule', Properties: rotation },
          Stream: { Type: 'AWS::Logs::LogStream', Properties: { LogGroupName: 'g' } },
          Policy: { Type: 'AWS::Kinesis::ResourcePolicy', Properties: { ResourceArn: 'a', ResourcePolicy: {} } },
          CDKMetadata: { Type: 'AWS::CDK::Metadata' },
        },
      } as never,
    });
    return { warn, getProviderFor };
  }

  it('warns per no-op type, then lists the unverified Cloud Control types, a sticky Cloud Control record included', async () => {
    const { warn } = await run(true);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/AWS::Redshift::Cluster without creating it.*Cluster will be reported created/);
    expect(lines[1]).toMatch(
      /not verified on AWS Emulator.*: AWS::Kinesis::ResourcePolicy, AWS::SecretsManager::RotationSchedule\./
    );
    expect(lines.join('\n')).not.toMatch(/SQS::Queue|LogStream|CDK::Metadata/);
  });

  it('does nothing on real AWS, not even a route lookup', async () => {
    const { warn, getProviderFor } = await run(false);
    expect(warn).not.toHaveBeenCalled();
    expect(getProviderFor).not.toHaveBeenCalled();
  });
});
