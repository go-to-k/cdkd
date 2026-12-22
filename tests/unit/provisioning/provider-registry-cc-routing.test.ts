import { describe, it, expect } from 'vite-plus/test';
import { CFN_ENFORCED_TOP_LEVEL_TYPES } from '../../../src/provisioning/top-level-required.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

function pickSdkUnwiredFixture(): { resourceType: string; property: string } {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    // A bare stub bag would trip the top-level `required` pre-flight.
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    const first = cov.sdkUnwired.entries().next();
    if (!first.done) {
      return { resourceType, property: first.value[0] };
    }
  }
  throw new Error(
    'PROPERTY_COVERAGE_BY_TYPE has no SDK-unwired entries — every Tier 1 ' +
      'type is fully handled. Update these tests to use a synthetic fixture.'
  );
}

function pickSdkUnwiredPair(): { resourceType: string; propA: string; propB: string } {
  for (const [resourceType, cov] of PROPERTY_COVERAGE_BY_TYPE) {
    if (CFN_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) continue;
    if (cov.sdkUnwired.size >= 2) {
      const sorted = Array.from(cov.sdkUnwired.keys()).sort((x, y) => x.localeCompare(y));
      return { resourceType, propA: sorted[0]!, propB: sorted[1]! };
    }
  }
  throw new Error(
    'PROPERTY_COVERAGE_BY_TYPE has no type with ≥2 SDK-unwired entries — ' +
      'the partial-override test needs at least one such type.'
  );
}

function stubSdkProvider(): ResourceProvider {
  return {
    create: () => Promise.resolve({ physicalId: 'phys' }),
    update: () => Promise.resolve({ physicalId: 'phys' }),
    delete: () => Promise.resolve(),
    getAttribute: () => Promise.resolve(undefined),
  } as unknown as ResourceProvider;
}

describe('ProviderRegistry.getProviderFor', () => {
  it('keeps a recorded Cloud Control subnet sticky when IPv6 and DNS64 become handled (#5778)', () => {
    const registry = new ProviderRegistry();
    const sdk = stubSdkProvider();
    registry.register('AWS::EC2::Subnet', sdk);
    const properties = { VpcId: 'vpc-test', CidrBlock: '10.0.0.0/24', Ipv6CidrBlock: '2001:db8:1234:1::/64', EnableDns64: true };
    expect(registry.getProviderFor({ resourceType: 'AWS::EC2::Subnet', properties }).provider).toBe(sdk);
    const recorded = registry.getProviderFor({ resourceType: 'AWS::EC2::Subnet', properties, provisionedBy: 'cc-api' });
    expect(recorded.provisionedBy).toBe('cc-api');
    expect(recorded.provider).toBe(registry.getCloudControlProvider());
  });

  it('routes Custom Resources via the Custom Resource provider, recorded as sdk', () => {
    const registry = new ProviderRegistry();
    const decision = registry.getProviderFor({
      resourceType: 'Custom::Foo',
      properties: { ServiceToken: 'arn:aws:lambda:::function:foo' },
    });
    expect(decision.provisionedBy).toBe('sdk');
    expect(decision.ccRouteReason).toBeUndefined();
    expect(decision.provider).not.toBe(registry.getCloudControlProvider());
  });

  it('routes AWS::CloudFormation::CustomResource the same way as Custom::*', () => {
    const registry = new ProviderRegistry();
    const decision = registry.getProviderFor({
      resourceType: 'AWS::CloudFormation::CustomResource',
      properties: {},
    });
    expect(decision.provisionedBy).toBe('sdk');
    expect(decision.provider).not.toBe(registry.getCloudControlProvider());
  });

  it('AUTO-ROUTES an existing provisionedBy: sdk resource whose template gained an SDK-unwired property', () => {
    const registry = new ProviderRegistry();
    const fx = pickSdkUnwiredFixture();
    registry.register(fx.resourceType, stubSdkProvider());

    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: { [fx.property]: 'x' },
      provisionedBy: 'sdk',
    });

    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.provider).toBe(registry.getCloudControlProvider());
    expect(decision.ccRouteReason?.properties).toEqual([fx.property]);
  });

  it('keeps an sdk-recorded resource on the SDK path when the drop is in the allow set', () => {
    const registry = new ProviderRegistry();
    const fx = pickSdkUnwiredFixture();
    registry.register(fx.resourceType, stubSdkProvider());
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);

    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: { [fx.property]: 'x' },
      provisionedBy: 'sdk',
    });

    expect(decision.provisionedBy).toBe('sdk');
    expect(decision.provider).not.toBe(registry.getCloudControlProvider());
    expect(decision.ccRouteReason).toBeUndefined();
  });

  it('keeps an existing provisionedBy: cc-api resource on Cloud Control (sticky)', () => {
    const registry = new ProviderRegistry();
    const fx = pickSdkUnwiredFixture();
    const sdk = stubSdkProvider();
    registry.register(fx.resourceType, sdk);

    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: {},
      provisionedBy: 'cc-api',
    });
    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.provider).toBe(registry.getCloudControlProvider());
  });

  it('EXEMPTS AWS::Scheduler::Schedule from the sticky cc-api rule (issue #961 migration)', () => {
    const registry = new ProviderRegistry();
    const sdk = stubSdkProvider();
    registry.register('AWS::Scheduler::Schedule', sdk);

    const decision = registry.getProviderFor({
      resourceType: 'AWS::Scheduler::Schedule',
      properties: { GroupName: 'my-group' },
      provisionedBy: 'cc-api',
    });
    expect(decision.provisionedBy).toBe('sdk');
    expect(decision.provider).toBe(sdk);
  });

  it('routes a Tier 1 type with no SDK-unwired properties to the SDK provider', () => {
    const registry = new ProviderRegistry();
    const fx = pickSdkUnwiredFixture();
    const sdk = stubSdkProvider();
    registry.register(fx.resourceType, sdk);

    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: {},
    });
    expect(decision.provisionedBy).toBe('sdk');
    expect(decision.provider).toBe(sdk);
    expect(decision.ccRouteReason).toBeUndefined();
  });

  it('auto-routes via Cloud Control when an SDK type would leave a property unwired (#614)', () => {
    const registry = new ProviderRegistry();
    const fx = pickSdkUnwiredFixture();
    const sdk = stubSdkProvider();
    registry.register(fx.resourceType, sdk);

    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: { [fx.property]: 'anything' },
    });
    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.provider).toBe(registry.getCloudControlProvider());
    expect(decision.ccRouteReason?.properties).toEqual([fx.property]);
  });

  it('partial --allow-unsupported-properties override still triggers CC for the non-overridden drops', () => {
    const pair = pickSdkUnwiredPair();
    const registry = new ProviderRegistry();
    const sdk = stubSdkProvider();
    registry.register(pair.resourceType, sdk);
    registry.allowUnsupportedProperties([`${pair.resourceType}:${pair.propA}`]);

    const decision = registry.getProviderFor({
      resourceType: pair.resourceType,
      properties: {
        [pair.propA]: 'allowed',
        [pair.propB]: 'not-allowed',
      },
    });
    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.ccRouteReason?.properties).toEqual([pair.propB]);
  });

  it('full --allow-unsupported-properties override keeps the resource on the SDK provider', () => {
    const fx = pickSdkUnwiredFixture();
    const registry = new ProviderRegistry();
    const sdk = stubSdkProvider();
    registry.register(fx.resourceType, sdk);
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);

    const decision = registry.getProviderFor({
      resourceType: fx.resourceType,
      properties: { [fx.property]: 'allowed' },
    });
    expect(decision.provisionedBy).toBe('sdk');
    expect(decision.provider).toBe(sdk);
  });

  it('routes a Tier 2 type (no SDK provider, CC-supported) via Cloud Control', () => {
    const registry = new ProviderRegistry();
    const decision = registry.getProviderFor({ resourceType: 'AWS::S3::Bucket' });
    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.provider).toBe(registry.getCloudControlProvider());
    expect(decision.ccRouteReason).toBeUndefined();
  });

  it('routes a --allow-unsupported-types escape-hatch type via Cloud Control optimistically', () => {
    const registry = new ProviderRegistry();
    registry.allowUnsupportedTypes(['AWS::AppMesh::Mesh']);
    const decision = registry.getProviderFor({ resourceType: 'AWS::AppMesh::Mesh' });
    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.provider).toBe(registry.getCloudControlProvider());
  });

  it('throws for a totally unsupported type with no SDK / CC / escape-hatch coverage', () => {
    const registry = new ProviderRegistry();
    // Cloud Control optimistically accepts any AWS:: type, so reaching this throw needs a
    // namespace that is neither AWS:: nor Custom::.
    expect(() =>
      registry.getProviderFor({ resourceType: 'ThirdParty::Made::Up' })
    ).toThrow(/No provider available/);
  });
});

describe('ProviderRegistry.findAutoRouteHits', () => {
  it('returns [] when no resource has actionable SDK-unwired properties', () => {
    const registry = new ProviderRegistry();
    expect(registry.findAutoRouteHits([])).toEqual([]);
    expect(
      registry.findAutoRouteHits([
        { logicalId: 'X', resourceType: 'AWS::S3::Bucket', properties: {} },
      ])
    ).toEqual([]);
  });

  it('returns one hit per resource with un-allowed SDK-unwired properties', () => {
    const fx = pickSdkUnwiredFixture();
    const registry = new ProviderRegistry();
    const hits = registry.findAutoRouteHits([
      {
        logicalId: 'X',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
      },
    ]);
    expect(hits).toEqual([
      {
        logicalId: 'X',
        resourceType: fx.resourceType,
        properties: [fx.property],
      },
    ]);
  });

  it('excludes a resource whose SDK-unwired properties are entirely in the allow set', () => {
    const fx = pickSdkUnwiredFixture();
    const registry = new ProviderRegistry();
    registry.allowUnsupportedProperties([`${fx.resourceType}:${fx.property}`]);
    const hits = registry.findAutoRouteHits([
      {
        logicalId: 'X',
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
      },
    ]);
    expect(hits).toEqual([]);
  });
});

describe('CC auto-route viability guard (NON_PROVISIONABLE / disableCcApiFallback)', () => {
  const FSX = 'AWS::FSx::FileSystem';

  const fsxStub = (): ResourceProvider =>
    ({ ...stubSdkProvider(), disableCcApiFallback: true }) as ResourceProvider;

  it('SDK-routes every FSx variant now that all config blocks are handled (issue #1068)', () => {
    const registry = new ProviderRegistry();
    const provider = fsxStub();
    registry.register(FSX, provider);
    for (const [fileSystemType, block] of [
      ['WINDOWS', 'WindowsConfiguration'],
      ['ONTAP', 'OntapConfiguration'],
      ['OPENZFS', 'OpenZFSConfiguration'],
    ] as const) {
      const decision = registry.getProviderFor({
        resourceType: FSX,
        properties: { FileSystemType: fileSystemType, [block]: { ThroughputCapacity: 8 } },
      });
      expect(decision.provider).toBe(provider);
      expect(decision.provisionedBy).toBe('sdk');
    }
  });

  it('does not reject any FSx variant template pre-flight (no SDK-unwired properties)', () => {
    const registry = new ProviderRegistry();
    registry.register(FSX, fsxStub());
    expect(() =>
      registry.validateResourceProperties([
        {
          logicalId: 'Win',
          resourceType: FSX,
          properties: { FileSystemType: 'WINDOWS', WindowsConfiguration: { ThroughputCapacity: 8 } },
        },
        {
          logicalId: 'Ontap',
          resourceType: FSX,
          properties: { FileSystemType: 'ONTAP', OntapConfiguration: { DeploymentType: 'MULTI_AZ_1' } },
        },
        {
          logicalId: 'Zfs',
          resourceType: FSX,
          // DeploymentType is required in this block, or the nested required pre-flight refuses.
          properties: {
            FileSystemType: 'OPENZFS',
            OpenZFSConfiguration: { ThroughputCapacity: 64, DeploymentType: 'SINGLE_AZ_1' },
          },
        },
      ])
    ).not.toThrow();
  });

  it('does not throw for a Lustre-only FSx template (no SDK-unwired properties)', () => {
    const registry = new ProviderRegistry();
    const provider = fsxStub();
    registry.register(FSX, provider);
    const decision = registry.getProviderFor({
      resourceType: FSX,
      properties: {
        FileSystemType: 'LUSTRE',
        StorageCapacity: 1200,
        SubnetIds: ['subnet-1'],
        LustreConfiguration: { DeploymentType: 'SCRATCH_2' },
      },
    });
    expect(decision.provider).toBe(provider);
    expect(decision.provisionedBy).toBe('sdk');
    expect(() =>
      registry.validateResourceProperties([
        {
          logicalId: 'Fs',
          resourceType: FSX,
          properties: { FileSystemType: 'LUSTRE', LustreConfiguration: {} },
        },
      ])
    ).not.toThrow();
  });

  it('a provider-level disableCcApiFallback opt-out also blocks the auto-route (CC-provisionable type)', () => {
    const fx = pickSdkUnwiredFixture();
    const registry = new ProviderRegistry();
    const provider = { ...stubSdkProvider(), disableCcApiFallback: true } as ResourceProvider;
    registry.register(fx.resourceType, provider);
    expect(() =>
      registry.getProviderFor({
        resourceType: fx.resourceType,
        properties: { [fx.property]: 'x' },
      })
    ).toThrow(/disableCcApiFallback/);
    expect(() =>
      registry.validateResourceProperties([
        { logicalId: 'X', resourceType: fx.resourceType, properties: { [fx.property]: 'x' } },
      ])
    ).toThrow(/disableCcApiFallback/);
  });
});
