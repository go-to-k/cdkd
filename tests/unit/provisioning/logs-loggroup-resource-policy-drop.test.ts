import { describe, it, expect, vi } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudWatchLogs: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: {
      send: vi.fn(() => Promise.resolve({ Account: '123456789012' })),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { findSdkUnwiredProperties } from '../../../src/provisioning/property-coverage.js';

const RESOURCE_TYPE = 'AWS::Logs::LogGroup';
const PROPERTY = 'ResourcePolicyDocument';

describe('AWS::Logs::LogGroup ResourcePolicyDocument (issue #1412)', () => {
  it('is NOT declared handled — the provider never delivers it to any Logs call', () => {
    const provider = new LogsLogGroupProvider();
    const handled = provider.handledProperties.get(RESOURCE_TYPE);
    expect(handled, 'LogsLogGroupProvider must declare handled properties').toBeDefined();
    expect([...handled!]).not.toContain(PROPERTY);
    expect([...handled!]).toEqual(
      expect.arrayContaining([
        'LogGroupName',
        'KmsKeyId',
        'RetentionInDays',
        'Tags',
        'DataProtectionPolicy',
        'LogGroupClass',
        'FieldIndexPolicies',
        'DeletionProtectionEnabled',
        'BearerTokenAuthenticationEnabled',
      ])
    );
  });

  it('is declared unhandledByDesign with a rationale naming the owning resource type', () => {
    const provider = new LogsLogGroupProvider();
    const byDesign = provider.unhandledByDesign?.get(RESOURCE_TYPE);
    expect(byDesign, 'the log group must carry an unhandledByDesign map').toBeDefined();
    const rationale = byDesign!.get(PROPERTY);
    expect(rationale, `${PROPERTY} must carry a rationale`).toBeDefined();
    expect(rationale!.length).toBeGreaterThan(20);
    expect(rationale).toMatch(/AWS::Logs::ResourcePolicy/);
  });

  it('is reported as SDK-unwired at pre-flight, so the resource auto-routes via CC API', () => {
    const drops = findSdkUnwiredProperties(RESOURCE_TYPE, {
      LogGroupName: '/cdkd/probe',
      ResourcePolicyDocument: { Version: '2012-10-17', Statement: [] },
    });
    expect(drops.map((d) => d.property)).toContain(PROPERTY);
  });

  it('routes a log group that sets it through Cloud Control, and one that does not through the SDK provider', () => {
    const registry = new ProviderRegistry();
    registry.register(RESOURCE_TYPE, new LogsLogGroupProvider());

    const withPolicy = registry.getProviderFor({
      resourceType: RESOURCE_TYPE,
      properties: {
        LogGroupName: '/cdkd/probe',
        ResourcePolicyDocument: { Version: '2012-10-17', Statement: [] },
      },
    });
    expect(withPolicy.provisionedBy).toBe('cc-api');
    expect(withPolicy.provider).toBe(registry.getCloudControlProvider());

    const withoutPolicy = registry.getProviderFor({
      resourceType: RESOURCE_TYPE,
      properties: { LogGroupName: '/cdkd/probe', RetentionInDays: 7 },
    });
    expect(withoutPolicy.provisionedBy).toBe('sdk');
    expect(withoutPolicy.provider).not.toBe(registry.getCloudControlProvider());
  });

  it('does not opt out of the Cloud Control fallback, so no template is hard-rejected', () => {
    // Accessed through a record view because the class does not declare `disableCcApiFallback`.
    const provider = new LogsLogGroupProvider() as unknown as Record<string, unknown>;
    expect(provider['disableCcApiFallback']).toBeUndefined();
  });
});
