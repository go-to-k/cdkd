/** Fixture types must have no SDK provider: `import()` routes only those to Cloud Control. */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();
const mockWarn = vi.fn();
const mockDebug = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: vi.fn() } },
    cloudFormation: { send: mockCloudFormationSend },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: mockDebug,
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return {
      child: () => child,
      debug: mockDebug,
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
    };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearPrimaryIdentifierCache } from '../../../src/provisioning/cc-import-identifier.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { describeTypeRetryDelays } from '../../../src/provisioning/describe-type.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';

const TYPE = 'AWS::Pinpoint::APNSChannel';

const APNS_SCHEMA = JSON.stringify({ readOnlyProperties: ['/properties/Id'] });

const APNS_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----zz-lane2847-zz';

function wireGetResource(model: Record<string, unknown>): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    if (cmd.constructor.name === 'GetResourceCommand') {
      return Promise.resolve({
        ResourceDescription: { Identifier: 'chan-1', Properties: JSON.stringify(model) },
      });
    }
    return Promise.reject(new Error(`unexpected command ${cmd.constructor.name}`));
  });
}

/**
 * Assert on one debug line, not the joined stream: two modules log the template's `Type`, so a
 * joined match cannot tell which was sanitised.
 */
function debugLineContaining(needle: string): string {
  const matches = mockDebug.mock.calls
    .map((c) => String(c[0]))
    .filter((line) => line.includes(needle));
  if (matches.length !== 1) {
    return `EXPECTED EXACTLY ONE debug line containing ${JSON.stringify(needle)}, got ${matches.length}`;
  }
  return matches[0] as string;
}

describe('CloudControlProvider.import attribute narrowing (issue #2847)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearReadOnlyPropertiesCache();
    clearPrimaryIdentifierCache();
    describeTypeRetryDelays.sleep = async () => {};
  });

  it('masks a writable model key carrying a credential while keeping the declared attribute', async () => {
    mockCloudFormationSend.mockResolvedValue({ Schema: APNS_SCHEMA });
    wireGetResource({
      Id: 'chan-1',
      PrivateKey: APNS_PRIVATE_KEY,
      BundleId: 'com.example.app',
    });

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    expect(result?.attributes).toEqual({
      Id: 'chan-1',
      PrivateKey: SECRET_MASK,
      BundleId: SECRET_MASK,
    });
    expect(JSON.stringify(result)).not.toContain(APNS_PRIVATE_KEY);
  });

  it('FAILS CLOSED when the schema cannot be resolved: every key masked, and a warning naming the grant', async () => {
    mockCloudFormationSend.mockRejectedValue(new Error('AccessDenied'));
    wireGetResource({ Id: 'chan-1', PrivateKey: APNS_PRIVATE_KEY });

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    expect(result?.attributes).toEqual({ Id: SECRET_MASK, PrivateKey: SECRET_MASK });
    expect(JSON.stringify(result)).not.toContain(APNS_PRIVATE_KEY);

    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('cloudformation:DescribeType');
    expect(warned).toContain(TYPE);
  });

  it('under --aws-emulator a registry miss certifies from the snapshot, with no Grant remedy', async () => {
    const miss = Object.assign(new Error(`The type '${TYPE}' cannot be found.`), {
      name: 'TypeNotFoundException',
      $metadata: { httpStatusCode: 404 },
    });
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9497' }));
    try {
      mockCloudFormationSend.mockRejectedValue(miss);
      wireGetResource({ Id: 'chan-1', PrivateKey: APNS_PRIVATE_KEY });

      const result = await new CloudControlProvider().import({
        logicalId: 'Chan',
        resourceType: TYPE,
        stackName: 'S',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId: 'chan-1',
      });

      expect(result?.attributes).toEqual({ Id: 'chan-1', PrivateKey: SECRET_MASK });
      const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).not.toContain('Grant cloudformation:DescribeType');
    } finally {
      setAwsEndpointOverrideSource(undefined);
    }
  });

  it('under --aws-emulator a miss on a type the snapshot lacks still fails closed, with no Grant remedy', async () => {
    const type = 'AWS::Pinpoint::NotInTheSnapshot8366';
    setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9497' }));
    try {
      mockCloudFormationSend.mockRejectedValue(
        Object.assign(new Error(`The type '${type}' cannot be found.`), {
          name: 'TypeNotFoundException',
          $metadata: { httpStatusCode: 404 },
        })
      );
      wireGetResource({ Id: 'chan-1', PrivateKey: APNS_PRIVATE_KEY });

      const result = await new CloudControlProvider().import({
        logicalId: 'Chan',
        resourceType: type,
        stackName: 'S',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId: 'chan-1',
      });

      expect(result?.attributes).toEqual({ Id: SECRET_MASK, PrivateKey: SECRET_MASK });
      const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain("AWS Emulator's CloudFormation registry has no schema");
      expect(warned).not.toContain('Grant cloudformation:DescribeType');
    } finally {
      setAwsEndpointOverrideSource(undefined);
    }
  });

  it('against real AWS a TypeNotFoundException keeps the Grant remedy', async () => {
    mockCloudFormationSend.mockRejectedValue(
      Object.assign(new Error('not found'), {
        name: 'TypeNotFoundException',
        $metadata: { httpStatusCode: 404 },
      })
    );
    wireGetResource({ Id: 'chan-1' });
    await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });
    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Grant cloudformation:DescribeType');
  });

  it('does not warn about a missing grant when the schema resolved fine', async () => {
    mockCloudFormationSend.mockResolvedValue({ Schema: APNS_SCHEMA });
    wireGetResource({ Id: 'chan-1', BundleId: 'com.example.app' });

    await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cloudformation:DescribeType');
  });

  it('masks an UNCERTIFIED container LEAF-WISE, keeping the shape the resolver dot-path walk needs', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ readOnlyProperties: ['/properties/Id'] }),
    });
    wireGetResource({
      Id: 'chan-1',
      Endpoint: { Address: 'db.example.com', Port: 5432 },
      Hosts: [{ Name: 'a' }, { Name: 'b' }],
    });

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    expect(result?.attributes).toEqual({
      Id: 'chan-1',
      Endpoint: { Address: SECRET_MASK, Port: SECRET_MASK },
      Hosts: [{ Name: SECRET_MASK }, { Name: SECRET_MASK }],
    });
    expect(typeof result?.attributes?.['Endpoint']).toBe('object');
    expect(Array.isArray(result?.attributes?.['Hosts'])).toBe(true);
    expect((result?.attributes?.['Hosts'] as unknown[]).length).toBe(2);
  });

  it('masks null / nested arrays / deep nesting, and leaves an EMPTY container empty', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ readOnlyProperties: ['/properties/Id'] }),
    });
    wireGetResource({
      Id: 'chan-1',
      Nulled: null,
      EmptyObj: {},
      EmptyArr: [],
      Matrix: [
        ['a', 'b'],
        ['c', 'd'],
      ],
      Deep: { a: { b: { c: 'zz-lane2847-deep' } } },
    });

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    expect(result?.attributes).toEqual({
      Id: 'chan-1',
      Nulled: SECRET_MASK,
      EmptyObj: {},
      EmptyArr: [],
      Matrix: [
        [SECRET_MASK, SECRET_MASK],
        [SECRET_MASK, SECRET_MASK],
      ],
      Deep: { a: { b: { c: SECRET_MASK } } },
    });
    expect(JSON.stringify(result)).not.toContain('zz-lane2847-deep');
  });

  // No read-only schema mock: that lookup is unreachable here. The unprimed mock serves the
  // primary-identifier DescribeType as "unknown".
  it.each([
    ['["zz-lane2847-scalar","b"]', 'an array'],
    ['null', 'null'],
    ['"zz-lane2847-scalar"', 'string'],
    ['42', 'number'],
    ['true', 'boolean'],
  ])('records no attributes and names the shape when the model parses to %s', async (raw, shape) => {
    mockCloudControlSend.mockImplementation(() =>
      Promise.resolve({ ResourceDescription: { Identifier: 'chan-1', Properties: raw } })
    );

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    expect(result?.physicalId).toBe('chan-1');
    expect(result?.attributes).toEqual({});
    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain(`parsed to ${shape}, not an object`);
    expect(warned).toContain('already records for this physical id are kept');
    expect(mockDebug.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
      'not an object'
    );
    expect(warned).not.toContain('zz-lane2847-scalar');
    expect(JSON.stringify(result)).not.toContain('zz-lane2847-scalar');
    expect(mockCloudFormationSend).toHaveBeenCalledTimes(1);
  });

  it('logs the SyntaxError NAME only, so an unparseable model cannot echo its own head into the log', async () => {
    const NEEDLE = 'zzSecret2847AKIAIOSFODNN7EXAMPLE';
    // V8 echoes only the first ten characters in a `SyntaxError`, so the head must be asserted
    // too, not just the whole needle.
    const SNIPPET = NEEDLE.slice(0, 10);
    mockCloudControlSend.mockImplementation(() =>
      Promise.resolve({
        ResourceDescription: { Identifier: 'chan-1', Properties: `${NEEDLE}{{{` },
      })
    );

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Failed to parse CC API ResourceModel');
    expect(warned).toContain('SyntaxError');
    expect(warned).toContain(TYPE);
    expect(warned).toContain('already records for this physical id are kept');
    expect(warned).not.toContain(SNIPPET);
    expect(warned).not.toContain('is not valid JSON');
    const everything = [...mockWarn.mock.calls, ...mockDebug.mock.calls]
      .map((c) => String(c[0]))
      .join('\n');
    expect(everything).not.toContain(SNIPPET);
    expect(result?.physicalId).toBe('chan-1');
    expect(result?.attributes).toEqual({});
    expect(JSON.stringify(result)).not.toContain(SNIPPET);
  });

  it('SANITISES the type and physical id in the two default-verbosity lines', async () => {
    const HOSTILE_ID = 'chan-1\u001b[31m\nFAKE: deploy succeeded';
    mockCloudControlSend.mockImplementation(() =>
      Promise.resolve({ ResourceDescription: { Identifier: 'x', Properties: 'not-json{{{' } })
    );

    await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: HOSTILE_ID,
    });

    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('chan-1');
    expect(warned).toContain(TYPE);
    expect(warned).not.toContain('\u001b');
    expect(warned).not.toContain('\nFAKE');
  });

  it('SANITISES the type in the unresolvable-schema warn too', async () => {
    const HOSTILE_TYPE = 'AWS::Zz2847::Thing\u001b[31m\nFAKE: import succeeded';
    mockCloudFormationSend.mockRejectedValue(new Error('AccessDenied'));
    wireGetResource({ Id: 'chan-1' });

    await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: HOSTILE_TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('AWS::Zz2847::Thing');
    expect(warned).toContain('cloudformation:DescribeType');
    expect(warned).not.toContain('\u001b');
    expect(warned).not.toContain('\nFAKE');
    const failureDebug = debugLineContaining('Failed to resolve read-only properties');
    expect(failureDebug).toContain('AWS::Zz2847::Thing');
    expect(failureDebug).not.toContain('\u001b');
    expect(failureDebug).not.toContain('\nFAKE');
  });

  it('SANITISES the type in BOTH debug lines a SUCCESSFUL schema lookup emits', async () => {
    const HOSTILE_TYPE = 'AWS::Zz2847::Thing\u001b[31m\nFAKE: import succeeded';
    mockCloudFormationSend.mockResolvedValue({ Schema: APNS_SCHEMA });
    wireGetResource({ Id: 'chan-1', PrivateKey: APNS_PRIVATE_KEY });

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: HOSTILE_TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    expect(result?.attributes).toEqual({ Id: 'chan-1', PrivateKey: SECRET_MASK });

    const maskDebug = debugLineContaining('Masked 1 non-attribute key(s)');
    expect(maskDebug).toContain('AWS::Zz2847::Thing');
    expect(maskDebug).not.toContain('\u001b');
    expect(maskDebug).not.toContain('\nFAKE');

    const resolvedDebug = debugLineContaining('top-level read-only properties for');
    expect(resolvedDebug).toContain('AWS::Zz2847::Thing');
    expect(resolvedDebug).not.toContain('\u001b');
    expect(resolvedDebug).not.toContain('\nFAKE');
  });

  it('REJECTS when the masking step throws, rather than degrading to empty attributes', async () => {
    // Deep enough that `JSON.parse` succeeds but the recursive masking overflows the stack with a
    // real `RangeError`.
    const DEPTH = 20_000;
    const deepModel = `{"Id":"chan-1","Deep":${'{"A":'.repeat(DEPTH)}"x"${'}'.repeat(DEPTH)}}`;
    mockCloudFormationSend.mockResolvedValue({ Schema: APNS_SCHEMA });
    mockCloudControlSend.mockImplementation(() =>
      Promise.resolve({
        ResourceDescription: { Identifier: 'chan-1', Properties: deepModel },
      })
    );

    await expect(
      new CloudControlProvider().import({
        logicalId: 'Chan',
        resourceType: TYPE,
        stackName: 'S',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId: 'chan-1',
      })
    ).rejects.toThrow(RangeError);

    const logged = [...mockWarn.mock.calls, ...mockDebug.mock.calls]
      .map((c) => String(c[0]))
      .join('\n');
    expect(logged).not.toContain('Failed to parse CC API ResourceModel');
  });

  it('keeps a model key literally named __proto__ as an OWN property rather than dropping it', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ readOnlyProperties: ['/properties/Id'] }),
    });
    mockCloudControlSend.mockImplementation(() =>
      Promise.resolve({
        ResourceDescription: {
          Identifier: 'chan-1',
          // Raw JSON text, so `__proto__` arrives as an own key via `JSON.parse`.
          Properties: '{"Id":"chan-1","__proto__":"zz-lane2847-proto"}',
        },
      })
    );

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: TYPE,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    const attrs = result?.attributes as Record<string, unknown>;
    expect(Object.hasOwn(attrs, '__proto__')).toBe(true);
    expect(attrs['__proto__']).toBe(SECRET_MASK);
    expect(JSON.stringify(result)).not.toContain('zz-lane2847-proto');
  });

  it('warns ONCE PER TYPE, not once per resource, when the schema is unresolvable', async () => {
    mockCloudFormationSend.mockRejectedValue(new Error('AccessDenied'));
    wireGetResource({ Id: 'chan-1' });
    const provider = new CloudControlProvider();

    for (const id of ['chan-1', 'chan-2', 'chan-3']) {
      await provider.import({
        logicalId: 'Chan',
        resourceType: TYPE,
        stackName: 'S',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId: id,
      });
    }

    const grantWarnings = mockWarn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('cloudformation:DescribeType'));
    expect(grantWarnings).toHaveLength(1);
  });

  it('masks every key with NO warning when the schema resolves but declares no attributes', async () => {
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify({}) });
    wireGetResource({ Id: 'chan-1', BundleId: 'com.example.app' });

    const result = await new CloudControlProvider().import({
      logicalId: 'Chan',
      resourceType: 'AWS::Example::NoAttrs',
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'chan-1',
    });

    expect(result?.attributes).toEqual({ Id: SECRET_MASK, BundleId: SECRET_MASK });
    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toContain('cloudformation:DescribeType');
  });

  it('keeps a nested attribute CONTAINER intact, so the resolver dot-path walk still resolves', async () => {
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({ readOnlyProperties: ['/properties/Endpoint/Address'] }),
    });
    wireGetResource({
      Endpoint: { Address: 'db.example.com', Port: 5432 },
      MasterUserPassword: 'zz-lane2847-pw',
    });

    const result = await new CloudControlProvider().import({
      logicalId: 'Db',
      resourceType: 'AWS::Example::Db',
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'db-1',
    });

    expect(result?.attributes).toEqual({
      Endpoint: { Address: 'db.example.com', Port: 5432 },
      MasterUserPassword: SECRET_MASK,
    });
  });
});

describe('CloudControlProvider.import keeps writable properties CloudFormation accepts in Fn::GetAtt (issue #3735)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearReadOnlyPropertiesCache();
    clearPrimaryIdentifierCache();
    describeTypeRetryDelays.sleep = async () => {};
  });

  it('records AvailabilityZone / InstanceType / Tenancy in the clear and still masks a writable non-attribute', async () => {
    const type = 'AWS::EC2::CapacityReservation';
    mockCloudFormationSend.mockResolvedValue({
      Schema: JSON.stringify({
        readOnlyProperties: ['/properties/Id', '/properties/AvailableInstanceCount'],
      }),
    });
    wireGetResource({
      Id: 'cr-1',
      AvailableInstanceCount: 2,
      AvailabilityZone: 'us-east-1a',
      InstanceType: 'm5.large',
      Tenancy: 'default',
      InstanceCount: 2,
    });

    const result = await new CloudControlProvider().import({
      logicalId: 'Res',
      resourceType: type,
      stackName: 'S',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'cr-1',
    });

    expect(result?.attributes).toEqual({
      Id: 'cr-1',
      AvailableInstanceCount: 2,
      AvailabilityZone: 'us-east-1a',
      InstanceType: 'm5.large',
      Tenancy: 'default',
      InstanceCount: SECRET_MASK,
    });
  });
});
