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
    for (const type of ['AWS::Redshift::Cluster', 'AWS::Lambda::Version', 'AWS::Logs::MetricFilter']) {
      expect(EMULATOR_CC_NOOP_TYPES.has(type)).toBe(true);
    }
    for (const [type, evidence] of [...EMULATOR_CC_NOOP_TYPES, ...EMULATOR_CC_APPLIED_TYPES]) {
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

describe('emulatorCcRouteWarnings', () => {
  const resources = [
    { logicalId: 'VersionA', resourceType: 'AWS::Lambda::Version' },
    { logicalId: 'Queue', resourceType: 'AWS::SQS::Queue' },
    { logicalId: 'VersionB', resourceType: 'AWS::Lambda::Version' },
    { logicalId: 'Cluster', resourceType: 'AWS::Redshift::Cluster' },
    { logicalId: 'Stream', resourceType: 'AWS::Logs::LogStream' },
    { logicalId: 'Zeta', resourceType: 'AWS::Zeta::Thing' },
    { logicalId: 'Alpha', resourceType: 'AWS::Alpha::Thing' },
    { logicalId: 'Alpha2', resourceType: 'AWS::Alpha::Thing' },
    { logicalId: 'Custom', resourceType: 'Custom::Thing' },
    { logicalId: 'CDKMetadata', resourceType: 'AWS::CDK::Metadata' },
  ];
  const route = (type: string): EmulatorRoute =>
    type === 'AWS::SQS::Queue' ? 'sdk' : type.startsWith('AWS::') ? 'cloud-control' : null;

  it('warns once per no-op type naming its resources, then once for every unverified type', () => {
    const lines = emulatorCcRouteWarnings(resources, route);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(
      /AWS::Lambda::Version without creating it.*VersionA, VersionB will be reported created but will not exist in the emulator/
    );
    expect(lines[1]).toMatch(/AWS::Redshift::Cluster.*Cluster will be reported created/);
    expect(lines[2]).toMatch(/not verified on AWS Emulator.*: AWS::Alpha::Thing, AWS::Zeta::Thing\./);
    const all = lines.join('\n');
    for (const quiet of ['SQS::Queue', 'LogStream', 'Custom::Thing', 'CDK::Metadata']) expect(all).not.toContain(quiet);
  });

  it('stays silent for a type an SDK provider serves, and prints no unverified line with none', () => {
    expect(
      emulatorCcRouteWarnings(resources.slice(0, 5), (t) => (t === 'AWS::Lambda::Version' ? 'sdk' : route(t)))
    ).toEqual([expect.stringMatching(/AWS::Redshift::Cluster/)]);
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
          Other: { Type: 'AWS::Other::Thing' },
        },
      } as never,
    });
    return { warn, getProviderType };
  }

  it('warns for a table type on the emulator', async () => {
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
    const { warn } = await run();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]![0])).toMatch(/AWS::Redshift::Cluster without creating it.*Cluster will be reported created/);
    expect(String(warn.mock.calls[1]![0])).toMatch(/not verified on AWS Emulator.*AWS::Other::Thing/);
  });

  it('does nothing on real AWS, not even a registry lookup', async () => {
    const { warn, getProviderType } = await run();
    expect(warn).not.toHaveBeenCalled();
    expect(getProviderType).not.toHaveBeenCalled();
  });
});
