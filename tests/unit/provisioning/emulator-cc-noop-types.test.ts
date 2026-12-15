import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import {
  EMULATOR_CC_NOOP_TYPES,
  emulatorCcNoopWarnings,
} from '../../../src/provisioning/emulator-cc-noop-types.js';

/**
 * go-to-k/cdkd#8351: the measured table of types AWS Emulator's Cloud Control
 * stores without creating.
 */
describe('EMULATOR_CC_NOOP_TYPES', () => {
  const { emulator } = loadProviderRegistries();

  it('holds no type an SDK provider serves under --aws-emulator (remove the row when one lands)', () => {
    const served = [...EMULATOR_CC_NOOP_TYPES.keys()].filter(
      (type) => emulator.getProviderType(type) === 'sdk'
    );
    expect(served).toEqual([]);
  });

  it('holds the types this issue measured, each with the read that found nothing', () => {
    for (const type of ['AWS::Redshift::Cluster', 'AWS::Lambda::Version', 'AWS::Logs::MetricFilter']) {
      expect(EMULATOR_CC_NOOP_TYPES.has(type)).toBe(true);
    }
    for (const [type, evidence] of EMULATOR_CC_NOOP_TYPES) {
      expect(type).toMatch(/^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/);
      expect(evidence.trim()).not.toBe('');
    }
  });

  it('keeps the Secrets Manager types out: their emulator providers apply them', () => {
    for (const type of [
      'AWS::SecretsManager::ResourcePolicy',
      'AWS::SecretsManager::RotationSchedule',
      'AWS::SecretsManager::SecretTargetAttachment',
    ]) {
      expect(EMULATOR_CC_NOOP_TYPES.has(type)).toBe(false);
      expect(emulator.getProviderType(type)).toBe('sdk');
    }
  });
});

describe('emulatorCcNoopWarnings', () => {
  const resources = [
    { logicalId: 'VersionA', resourceType: 'AWS::Lambda::Version' },
    { logicalId: 'Queue', resourceType: 'AWS::SQS::Queue' },
    { logicalId: 'VersionB', resourceType: 'AWS::Lambda::Version' },
    { logicalId: 'Cluster', resourceType: 'AWS::Redshift::Cluster' },
  ];

  it('warns once per table type, naming each of its resources, and nothing for other types', () => {
    const lines = emulatorCcNoopWarnings(resources, () => false);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /AWS::Lambda::Version without creating it.*VersionA, VersionB will be reported created but will not exist in the emulator/
    );
    expect(lines[1]).toMatch(/AWS::Redshift::Cluster.*Cluster will be reported created/);
    expect(lines.join('\n')).not.toMatch(/Queue/);
  });

  it('stays silent for a type an SDK provider serves', () => {
    expect(emulatorCcNoopWarnings(resources, (t) => t === 'AWS::Lambda::Version')).toEqual([
      expect.stringMatching(/AWS::Redshift::Cluster/),
    ]);
  });
});

describe('the deploy pre-flight warns under --aws-emulator only', () => {
  afterEach(() => setAwsEndpointOverrideSource(undefined));

  async function run(): Promise<{ warn: ReturnType<typeof vi.fn>; getProviderType: ReturnType<typeof vi.fn> }> {
    const { validateAndBuildGraph } = await import(
      '../../../src/deployment/deploy-engine/deploy-flow/validate.js'
    );
    const warn = vi.fn();
    const getProviderType = vi.fn((type: string) => (type === 'AWS::SQS::Queue' ? 'sdk' : 'cloud-control'));
    const engine = {
      providerRegistry: {
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        getAllowedUnsupportedProperties: () => new Set<string>(),
        getProviderType,
      },
      logger: { debug: vi.fn(), warn },
      dagBuilder: { buildGraph: vi.fn(), getExecutionLevels: vi.fn(() => []) },
      noEchoRun: { noEchoConditions: undefined },
    };
    await validateAndBuildGraph(engine as never, {
      currentState: { resources: {} } as never,
      effectiveTemplate: {
        Resources: {
          Cluster: { Type: 'AWS::Redshift::Cluster' },
          Queue: { Type: 'AWS::SQS::Queue' },
        },
      } as never,
    });
    return { warn, getProviderType };
  }

  it('warns for a table type on the emulator', async () => {
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
    const { warn } = await run();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/AWS::Redshift::Cluster without creating it.*Cluster will be reported created/);
  });

  it('does nothing on real AWS, not even a registry lookup', async () => {
    const { warn, getProviderType } = await run();
    expect(warn).not.toHaveBeenCalled();
    expect(getProviderType).not.toHaveBeenCalled();
  });
});
