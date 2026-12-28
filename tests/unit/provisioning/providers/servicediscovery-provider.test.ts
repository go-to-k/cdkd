import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-servicediscovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-servicediscovery')>();
  return {
    ...actual,
    ServiceDiscoveryClient: vi.fn(() => ({ send: mockSend })),
  };
});
vi.mock('../../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(function (this: unknown) { return this; }) };
  return { getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
});

import {
  CreateServiceCommand,
  GetNamespaceCommand,
  GetOperationCommand,
  GetServiceCommand,
  ListNamespacesCommand,
  TagResourceCommand,
  UpdateServiceAttributesCommand,
  UpdateServiceCommand,
} from '@aws-sdk/client-servicediscovery';
import { ServiceDiscoveryProvider } from '../../../../src/provisioning/providers/servicediscovery-provider.js';
import { ProvisioningError } from '../../../../src/utils/error-handler.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';
import { generatedNameFor, withStackScope } from '../../../../src/provisioning/resource-name.js';
import { getLogger } from '../../../../src/utils/logger.js';

describe('ServiceDiscoveryProvider — import', () => {
  let provider: ServiceDiscoveryProvider;
  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset(); // drop queued Once values a failed test left behind
    provider = new ServiceDiscoveryProvider();
  });

  function makeNamespaceInput(overrides: Record<string, unknown> = {}) {
    return {
      logicalId: 'MyNs',
      resourceType: 'AWS::ServiceDiscovery::PrivateDnsNamespace',
      stackName: 'MyStack',
      region: 'us-east-1',
      properties: { Name: 'example.local' } as Record<string, unknown>,
      ...overrides,
    };
  }

  function makeServiceInput(overrides: Record<string, unknown> = {}) {
    return {
      logicalId: 'MySvc',
      resourceType: 'AWS::ServiceDiscovery::Service',
      stackName: 'MyStack',
      region: 'us-east-1',
      properties: {} as Record<string, unknown>,
      ...overrides,
    };
  }

  describe('PrivateDnsNamespace', () => {
    it('verifies explicit Id via GetNamespace', async () => {
      mockSend.mockResolvedValueOnce({ Namespace: { Id: 'ns-abc' } });
      const result = await provider.import!(
        makeNamespaceInput({ knownPhysicalId: 'ns-abc' })
      );
      expect(result).toEqual({ physicalId: 'ns-abc', attributes: {} });
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetNamespaceCommand);
    });

    it('finds namespace by Name property when listing', async () => {
      mockSend
        .mockResolvedValueOnce({
          Namespaces: [
            { Id: 'ns-mine', Arn: 'arn:mine', Name: 'example.local' },
            { Id: 'ns-other', Arn: 'arn:other', Name: 'other.local' },
          ],
          NextToken: undefined,
        });
      const result = await provider.import!(makeNamespaceInput());
      expect(result?.physicalId).toBe('ns-mine');
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(ListNamespacesCommand);
    });
  });

  describe('Service', () => {
    it('verifies explicit Id via GetService', async () => {
      const arn = 'arn:aws:servicediscovery:us-east-1:123456789012:service/svc-abc';
      mockSend.mockResolvedValueOnce({ Service: { Id: 'svc-abc', Arn: arn, Name: 'api' } });
      const result = await provider.import!(
        makeServiceInput({ knownPhysicalId: 'svc-abc' })
      );
      // Issue #3627: the same map `create()` records (`Name` resolved to the id).
      expect(result).toStrictEqual({
        physicalId: 'svc-abc',
        attributes: { Id: 'svc-abc', Arn: arn, Name: 'api' },
      });
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetServiceCommand);
    });

    // Issue #1134: the `aws:cdk:path` tag walk was removed. AWS rejects
    // `aws:`-prefixed tag writes, so that tag never exists on a real service
    // and the walk could never match. A service without an explicit id now
    // returns null without listing anything.
    it('returns null without listing when no explicit id is supplied', async () => {
      const result = await provider.import!(makeServiceInput());
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  it('returns null for unsupported resource types', async () => {
    // Instance is the one ServiceDiscovery type this provider does NOT
    // handle (HttpNamespace / PublicDnsNamespace gained support in #1044).
    const result = await provider.import!(
      makeServiceInput({ resourceType: 'AWS::ServiceDiscovery::Instance' })
    );
    expect(result).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
  });

  describe('HttpNamespace / PublicDnsNamespace', () => {
    it.each([
      ['AWS::ServiceDiscovery::HttpNamespace'],
      ['AWS::ServiceDiscovery::PublicDnsNamespace'],
    ])('verifies explicit Id via GetNamespace for %s', async (resourceType) => {
      mockSend.mockResolvedValueOnce({ Namespace: { Id: 'ns-abc' } });
      const result = await provider.import!(
        makeNamespaceInput({ resourceType, knownPhysicalId: 'ns-abc' })
      );
      expect(result).toEqual({ physicalId: 'ns-abc', attributes: {} });
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(GetNamespaceCommand);
    });
  });
});

describe('ServiceDiscoveryProvider — update', () => {
  let provider: ServiceDiscoveryProvider;
  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset(); // drop queued Once values a failed test left behind
    provider = new ServiceDiscoveryProvider();
  });

  it.each([
    ['AWS::ServiceDiscovery::PrivateDnsNamespace'],
    ['AWS::ServiceDiscovery::HttpNamespace'],
    ['AWS::ServiceDiscovery::PublicDnsNamespace'],
    ['AWS::ServiceDiscovery::Service'],
  ])(
    'no-op silent success for %s when properties carry no mutable fields',
    async (resourceType) => {
      // When the diff is purely on immutable fields, the
      // replacement-detection layer routes through DELETE+CREATE.
      // If `update()` is somehow called with no mutable fields, it
      // returns silently rather than firing a destructive empty
      // UpdateService (which AWS interprets as "delete this config").
      const result = await provider.update('MyId', 'phys-id', resourceType, {}, {});
      expect(result).toMatchObject({ physicalId: 'phys-id', wasReplaced: false });
      expect(mockSend).not.toHaveBeenCalled();
    }
  );
});

// go-to-k/cdkd#8559: a Description / HealthCheckConfig removed from the template
// is CLEARED, on its own or beside another change, and a removed DnsConfig is
// refused, as CloudFormation's handler does since AWS fixed it on 2026-12-10
// (re-measured live in us-east-1; the #1160 A/Bs recorded the bug).
describe('ServiceDiscoveryProvider — Service property removal follows CloudFormation (#8559)', () => {
  let provider: ServiceDiscoveryProvider;
  const LIVE_ARN = 'arn:aws:servicediscovery:us-east-1:111111111111:service/srv-1';
  const FULL = {
    Name: 'svc',
    NamespaceId: 'ns-abc',
    Description: 'template-desc',
    DnsConfig: { RoutingPolicy: 'WEIGHTED', DnsRecords: [{ Type: 'A', TTL: 120 }] },
    HealthCheckConfig: { Type: 'HTTP', ResourcePath: '/health', FailureThreshold: 3 },
  };
  const TYPE = 'AWS::ServiceDiscovery::Service';

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset(); // drop queued Once values a failed test left behind
    provider = new ServiceDiscoveryProvider();
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetServiceCommand) {
        return {
          Service: {
            Id: 'srv-1',
            Arn: LIVE_ARN,
            Description: 'live-desc',
            DnsConfig: { NamespaceId: 'ns-abc', RoutingPolicy: 'WEIGHTED', DnsRecords: [{ Type: 'A', TTL: 120 }] },
            HealthCheckConfig: { Type: 'HTTP', ResourcePath: '/live', FailureThreshold: 4 },
          },
        };
      }
      if (cmd instanceof UpdateServiceCommand) return { OperationId: 'op-1' };
      if (cmd instanceof GetOperationCommand) return { Operation: { Status: 'SUCCESS' } };
      return {};
    });
  });

  const updateCall = () => mockSend.mock.calls.find(([c]) => c instanceof UpdateServiceCommand);
  const sentChange = () => {
    const call = updateCall();
    expect(call).toBeDefined();
    return (call![0] as UpdateServiceCommand).input.Service!;
  };
  const getServiceCalls = () => mockSend.mock.calls.filter(([c]) => c instanceof GetServiceCommand).length;
  /** FULL minus `drop`, with `patch` merged over it. */
  const desired = (drop: (keyof typeof FULL)[], patch: Record<string, unknown> = {}) => {
    const copy: Record<string, unknown> = { ...FULL, ...patch };
    for (const key of drop) delete copy[key];
    return copy;
  };
  const ttl = (n: number) => ({ RoutingPolicy: 'WEIGHTED', DnsRecords: [{ Type: 'A', TTL: n }] });

  // Each removal, with and without the engine's changed keys (a deploy passes
  // them; a rollback revert or `drift --revert` does not).
  for (const changedProperties of [undefined, 'engine'] as const) {
    const keysFor = (keys: string[]) =>
      changedProperties === undefined ? undefined : { changedProperties: new Set(keys) };

    describe(changedProperties === undefined ? 'without changed keys' : 'with the engine changed keys', () => {
      it.each([
        ['Description', [], 'HealthCheckConfig'],
        ['HealthCheckConfig', [], 'Description'],
        ['Description', ['HealthCheckConfig'], undefined],
      ] as const)(
        '%s removed on its own (beside %j removed): UpdateService is sent without it, clearing it',
        async (key, alsoRemoved, kept) => {
          const removed = [key, ...alsoRemoved];
          await provider.update('Svc', 'srv-1', TYPE, desired(removed), structuredClone(FULL), keysFor(removed));
          const change = sentChange();
          for (const k of removed) expect(Object.hasOwn(change, k)).toBe(false);
          if (kept !== undefined) expect(change[kept]).toEqual(FULL[kept]);
          expect(change.DnsConfig).toEqual({ DnsRecords: FULL.DnsConfig.DnsRecords });
          // The removed field is never re-filled from the live service.
          expect(getServiceCalls()).toBe(0);
        }
      );

      it.each([['Description'], ['HealthCheckConfig']] as const)(
        '%s removed beside a DnsRecords TTL change: the TTL is sent and the removed field cleared',
        async (key) => {
          await provider.update(
            'Svc',
            'srv-1',
            TYPE,
            desired([key], { DnsConfig: ttl(240) }),
            structuredClone(FULL),
            keysFor([key, 'DnsConfig'])
          );
          const change = sentChange();
          expect(change.DnsConfig).toEqual({ DnsRecords: [{ Type: 'A', TTL: 240 }] });
          expect(Object.hasOwn(change, key)).toBe(false);
          expect(getServiceCalls()).toBe(0);
        }
      );

      it.each([
        ['DnsConfig removed whole', desired(['DnsConfig'])],
        ['DnsConfig removed beside a Description change', desired(['DnsConfig'], { Description: 'changed' })],
        ['DnsConfig.DnsRecords removed', desired([], { DnsConfig: { RoutingPolicy: 'WEIGHTED' } })],
      ])('%s: refused before any call, naming the way out', async (_label, next) => {
        const err = await provider
          .update('Svc', 'srv-1', TYPE, next, structuredClone(FULL), keysFor(['DnsConfig', 'Description']))
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProvisioningError);
        expect((err as ProvisioningError).message).toContain(
          'Cannot update service discovery service Svc: its DnsConfig (or DnsConfig.DnsRecords) was removed'
        );
        expect((err as ProvisioningError).message).toContain('Keep DnsConfig in the template, or replace the service');
        expect(isMarkedNonRetryable(err)).toBe(true);
        expect(mockSend).not.toHaveBeenCalled();
      });
    });
  }

  it('a service that never had DnsRecords (an HTTP service) is not refused for an absent DnsConfig', async () => {
    const prev = { Name: 'svc', NamespaceId: 'ns-http', Description: 'template-desc', ServiceAttributes: { k: 'v1' } };
    await provider.update('Svc', 'srv-1', TYPE, { Name: 'svc', NamespaceId: 'ns-http', ServiceAttributes: { k: 'v2' } }, prev);
    // The removed Description is sent (AWS refuses UpdateService there; #6484
    // pins that arm) and the attribute change applied.
    expect(Object.hasOwn(sentChange(), 'Description')).toBe(false);
    expect(mockSend.mock.calls.some(([c]) => c instanceof UpdateServiceAttributesCommand)).toBe(true);
  });

  it('the engine naming only a DnsConfig it reports unchanged does not refuse a stale record', async () => {
    const update = (key: string) =>
      provider.update('Svc', 'srv-1', TYPE, desired(['DnsConfig'], { Tags: [{ Key: 'k', Value: 'v' }] }), FULL, {
        changedProperties: new Set([key]),
      });
    expect((await update('Tags')).leftOutProperties).toContain('Description');
    expect(updateCall()).toBeUndefined();
    // With nothing to send at all, too.
    const same = await provider.update('Svc', 'srv-1', TYPE, FULL, { ...FULL, Description: '***' }, {
      changedProperties: new Set(),
    });
    expect(same.leftOutProperties).toContain('Description');
    expect(updateCall()).toBeUndefined();
    // Every one of them is sent with a change of any.
    expect((await update('Description')).leftOutProperties).toBeUndefined();
  });

  // The state record is REDACTED while the desired bag is resolved, so a
  // recorded `{{resolve:` / `***` leaf counts as CHANGED: never dropping a
  // real template change. That is the fallback: a deploy passes the keys that
  // changed template to template (go-to-k/cdkd#5112, below).
  it.each([
    [
      'a secret reference swapped for another',
      '{{resolve:secretsmanager:svc-desc-a:SecretString:d}}',
      'plaintext-b',
    ],
    ['text around an unchanged reference changed', 'dev {{resolve:ssm-secure:/svc/x}}', 'prod s3cr3t'],
    ['a plain Description containing *** changed', 'a *** b', 'c *** d'],
  ])('a recorded stand-in leaf counts as changed, so the update is SENT: %s', async (_label, recorded, next) => {
    await provider.update('Svc', 'srv-1', TYPE, desired([], { Description: next }), {
      ...structuredClone(FULL),
      Description: recorded,
    });
    expect(sentChange().Description).toBe(next);
  });

  const STAND_INS = [
    ['a secret dynamic reference', '{{resolve:secretsmanager:svc-desc:SecretString:d}}'],
    ['a NoEcho mask', '***'],
  ] as const;

  // go-to-k/cdkd#5112: the provider half only. Which keys the ENGINE hands
  // over (a NoEcho `***` is left out only once AWS confirmed holding it) is
  // pinned in tests/unit/deployment/deploy-engine-changed-properties-5112.test.ts.
  it.each(STAND_INS)(
    'given changed keys leaving out an unchanged Description recorded as %s, a removed HealthCheckConfig beside it is still sent, clearing the health check',
    async (_label, recorded) => {
      await provider.update(
        'Svc',
        'srv-1',
        TYPE,
        desired(['HealthCheckConfig'], { Description: 'resolved-plaintext' }),
        { ...structuredClone(FULL), Description: recorded },
        { changedProperties: new Set(['HealthCheckConfig']) }
      );
      const change = sentChange();
      expect(change.Description).toBe('resolved-plaintext');
      expect(Object.hasOwn(change, 'HealthCheckConfig')).toBe(false);
    }
  );

  it.each(STAND_INS)(
    'given changed keys leaving out an unchanged Description recorded as %s, a Tags-only change sends no UpdateService',
    async (_label, recorded) => {
      await provider.update(
        'Svc',
        'srv-1',
        TYPE,
        desired([], { Description: 'resolved-plaintext' }),
        { ...structuredClone(FULL), Description: recorded },
        { changedProperties: new Set<string>() }
      );
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it('with the engine changed keys, a DnsConfig left out of them sends no records even beside a recorded stand-in TTL', async () => {
    await provider.update(
      'Svc',
      'srv-1',
      TYPE,
      desired([], { DnsConfig: ttl(300) }),
      { ...structuredClone(FULL), DnsConfig: { RoutingPolicy: 'WEIGHTED', DnsRecords: [{ Type: 'A', TTL: '***' }] } },
      { changedProperties: new Set<string>() }
    );
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('a recorded stand-in leaf inside HealthCheckConfig does not hide a change to a sibling leaf', async () => {
    const hc = { Type: 'HTTP', ResourcePath: '/resolved', FailureThreshold: 2 };
    await provider.update('Svc', 'srv-1', TYPE, desired([], { HealthCheckConfig: hc }), {
      ...FULL,
      HealthCheckConfig: { Type: 'HTTP', ResourcePath: '{{resolve:ssm:/svc/path}}', FailureThreshold: 3 },
    });
    expect(sentChange().HealthCheckConfig).toEqual(hc);
  });

  it('Description removed + HealthCheckConfig changed: the Description is cleared (omitted)', async () => {
    const hc = { Type: 'HTTP', ResourcePath: '/health', FailureThreshold: 2 };
    await provider.update('Svc', 'srv-1', TYPE, desired(['Description'], { HealthCheckConfig: hc }), FULL);
    const change = sentChange();
    expect(Object.hasOwn(change, 'Description')).toBe(false);
    expect(change.HealthCheckConfig).toEqual(hc);
  });

  it('a DnsRecords-only change sends the declared Description and HealthCheckConfig with no read-back', async () => {
    await provider.update('Svc', 'srv-1', TYPE, desired([], { DnsConfig: ttl(240) }), FULL);
    const change = sentChange();
    expect(change.Description).toBe('template-desc');
    expect(change.HealthCheckConfig).toEqual(FULL.HealthCheckConfig);
    expect(getServiceCalls()).toBe(0);
  });

  it('a declared but unchanged bag sends no UpdateService (a Tags-only change)', async () => {
    await provider.update('Svc', 'srv-1', TYPE, desired([], { Tags: [{ Key: 'k', Value: 'v' }] }), structuredClone(FULL));
    expect(updateCall()).toBeUndefined();
    const tag = mockSend.mock.calls.find(([c]) => c instanceof TagResourceCommand);
    expect((tag![0] as TagResourceCommand).input.ResourceARN).toBe(LIVE_ARN);
  });

  it('a removal beside a Tags change sends the UpdateService and tags the read ARN', async () => {
    await provider.update('Svc', 'srv-1', TYPE, desired(['Description'], { Tags: [{ Key: 'k', Value: 'v' }] }), FULL);
    expect(Object.hasOwn(sentChange(), 'Description')).toBe(false);
    expect(getServiceCalls()).toBe(1);
    const tag = mockSend.mock.calls.find(([c]) => c instanceof TagResourceCommand);
    expect((tag![0] as TagResourceCommand).input.ResourceARN).toBe(LIVE_ARN);
  });

  it('declares every handled Service property removal-handled, so no unhandled-removal warning fires', () => {
    const handled = provider.handledProperties.get(TYPE)!;
    const declared = provider.removalHandledInUpdate.get(TYPE)!;
    expect([...handled].filter((k) => !declared.has(k))).toEqual([]);
    expect(provider.removalDefaults.has(TYPE)).toBe(false);
  });
});

// go-to-k/cdkd#5348: CloudFormation generates a name the template omits; the
// provider used to refuse the create before any call.
describe('ServiceDiscoveryProvider — Service without a Name (#5348)', () => {
  const TYPE = 'AWS::ServiceDiscovery::Service';
  const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  let provider: ServiceDiscoveryProvider;
  const createdName = (): unknown =>
    (
      mockSend.mock.calls.find(([c]) => c instanceof CreateServiceCommand)?.[0] as
        | CreateServiceCommand
        | undefined
    )?.input.Name;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset(); // drop queued Once values a failed test left behind
    provider = new ServiceDiscoveryProvider();
    mockSend.mockResolvedValue({
      Service: { Id: 'srv-1', Arn: 'arn:aws:servicediscovery:us-east-1:0:service/srv-1' },
    });
  });

  it.each([
    ['no Name', {}],
    ['an empty Name', { Name: '' }],
  ])('%s: sends the generated name and records it', async (_label, extra) => {
    const result = await withStackScope(
      { stackName: 'MyStack', stackInstanceId: ID, nameGenerations: new Map() },
      () => provider.create('MyService', TYPE, { NamespaceId: 'ns-1', ...extra })
    );

    const sent = createdName();
    expect(sent).toMatch(/^MyStack-MyService-[0-9a-f]{12}$/);
    expect(sent).toBe(
      withStackScope(
        { stackName: 'MyStack', stackInstanceId: ID, nameGenerations: new Map() },
        () => generatedNameFor(TYPE, 'MyService')
      )
    );
    expect(result.physicalId).toBe('srv-1');
    expect(result.attributes?.['Name']).toBe(sent);
  });

  it('on a legacy stack (no instance id): the stack-prefixed name', async () => {
    await withStackScope(
      { stackName: 'MyStack', stackInstanceId: undefined, nameGenerations: undefined },
      () => provider.create('MyService', TYPE, { NamespaceId: 'ns-1' })
    );

    expect(createdName()).toBe('MyStack-MyService');
  });

  it('a long stack name still yields one DNS label of at most 63 characters', async () => {
    await withStackScope(
      { stackName: `S${'x'.repeat(120)}`, stackInstanceId: ID, nameGenerations: new Map() },
      () => provider.create('MyService', TYPE, { NamespaceId: 'ns-1' })
    );

    const sent = createdName() as string;
    expect(sent.length).toBeLessThanOrEqual(63);
    expect(sent).toMatch(/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_]$/);
  });

  it('a declared name is sent as is', async () => {
    await withStackScope(
      { stackName: 'MyStack', stackInstanceId: ID, nameGenerations: new Map() },
      () => provider.create('MyService', TYPE, { Name: 'declared', NamespaceId: 'ns-1' })
    );

    expect(createdName()).toBe('declared');
  });
});

// go-to-k/cdkd#5373: `UpdateService`'s `DnsConfigChange` has no member for
// `DnsConfig.NamespaceId` or `DnsConfig.RoutingPolicy`. CloudFormation, measured
// in us-east-1, leaves both as they are and reports UPDATE_COMPLETE (no
// replacement, no failure); cdkd matches that outcome and names them in a
// warning instead of staying silent, once the live service confirms the
// difference.
describe('ServiceDiscoveryProvider — unapplied DnsConfig members are named (#5373)', () => {
  const TYPE = 'AWS::ServiceDiscovery::Service';
  const BASE = {
    Name: 'svc',
    Description: 'desc',
    DnsConfig: {
      NamespaceId: 'ns-a',
      RoutingPolicy: 'MULTIVALUE',
      DnsRecords: [{ Type: 'A', TTL: 60 }],
    },
  };
  let provider: ServiceDiscoveryProvider;
  const warn = () => getLogger().child('x').warn as ReturnType<typeof vi.fn>;
  const warnings = () => warn().mock.calls.map(([m]) => String(m));
  const dns = (patch: Record<string, unknown>) => ({ ...BASE, DnsConfig: { ...BASE.DnsConfig, ...patch } });
  const sentChange = () =>
    (mockSend.mock.calls.find(([c]) => c instanceof UpdateServiceCommand)?.[0] as UpdateServiceCommand | undefined)
      ?.input.Service;

  /** What AWS holds: the BASE values, never changed by an update. */
  let live: Record<string, unknown> | Error;
  const nonReads = () => mockSend.mock.calls.filter(([c]) => !(c instanceof GetServiceCommand));

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockReset(); // drop queued Once values a failed test left behind
    provider = new ServiceDiscoveryProvider();
    live = { Id: 'srv-1', NamespaceId: 'ns-a', DnsConfig: { ...BASE.DnsConfig } };
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateServiceCommand) return { OperationId: 'op-1' };
      if (cmd instanceof GetOperationCommand) return { Operation: { Status: 'SUCCESS' } };
      if (cmd instanceof GetServiceCommand) {
        if (live instanceof Error) throw live;
        return { Service: live };
      }
      return {};
    });
  });

  it('a RoutingPolicy change on its own sends nothing and names the member, pointing at a new Name', async () => {
    await provider.update('Svc', 'srv-1', TYPE, dns({ RoutingPolicy: 'WEIGHTED' }), structuredClone(BASE));
    expect(nonReads()).toEqual([]);
    expect(warnings()).toEqual([
      'Svc (AWS::ServiceDiscovery::Service): DnsConfig.RoutingPolicy changed, but Cloud Map cannot change it on an existing service, so the service keeps its current value, as CloudFormation does. To change it, replace the service, for example by giving it a new Name.',
    ]);
  });

  it('a DnsConfig.NamespaceId change on its own sends nothing and points at the top-level NamespaceId', async () => {
    await provider.update('Svc', 'srv-1', TYPE, dns({ NamespaceId: 'ns-b' }), structuredClone(BASE));
    expect(nonReads()).toEqual([]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('DnsConfig.NamespaceId changed');
    expect(warnings()[0]).toContain('declare the namespace in the top-level NamespaceId');
  });

  it('both beside a TTL change: the records are sent without either member, and both are named in one warning', async () => {
    await provider.update(
      'Svc',
      'srv-1',
      TYPE,
      dns({ NamespaceId: 'ns-b', RoutingPolicy: 'WEIGHTED', DnsRecords: [{ Type: 'A', TTL: 90 }] }),
      structuredClone(BASE)
    );
    expect(sentChange()?.DnsConfig).toStrictEqual({ DnsRecords: [{ Type: 'A', TTL: 90 }] });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(
      'DnsConfig.NamespaceId and DnsConfig.RoutingPolicy changed, but Cloud Map cannot change them on an existing service, so the service keeps its current values'
    );
  });

  it('beside a Description change: the Description is sent and the member is named', async () => {
    await provider.update(
      'Svc',
      'srv-1',
      TYPE,
      { ...dns({ RoutingPolicy: 'WEIGHTED' }), Description: 'changed' },
      structuredClone(BASE)
    );
    expect(sentChange()?.Description).toBe('changed');
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('DnsConfig.RoutingPolicy changed');
  });

  it.each([
    ['an added member', { ...BASE, DnsConfig: { DnsRecords: BASE.DnsConfig.DnsRecords } }, BASE, 'NamespaceId'],
    ['a removed member', BASE, { ...BASE, DnsConfig: { DnsRecords: BASE.DnsConfig.DnsRecords } }, 'NamespaceId'],
  ])('%s counts as a change while AWS holds another value', async (_label, previous, next, member) => {
    live = { Id: 'srv-1', NamespaceId: 'ns-z', DnsConfig: { ...BASE.DnsConfig, RoutingPolicy: 'WEIGHTED' } };
    await provider.update('Svc', 'srv-1', TYPE, structuredClone(next), structuredClone(previous));
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(`DnsConfig.${member} and DnsConfig.RoutingPolicy changed`);
  });

  it.each([
    ['nothing changed', () => provider.update('Svc', 'srv-1', TYPE, structuredClone(BASE), structuredClone(BASE))],
    [
      'only the records changed',
      () =>
        provider.update('Svc', 'srv-1', TYPE, dns({ DnsRecords: [{ Type: 'A', TTL: 90 }] }), structuredClone(BASE)),
    ],
    [
      'DnsConfig removed whole (refused instead, #8559)',
      () =>
        provider
          .update('Svc', 'srv-1', TYPE, { Name: 'svc', Description: 'desc' }, structuredClone(BASE))
          .catch(() => undefined),
    ],
    [
      'the engine says DnsConfig did not change template to template',
      () =>
        provider.update('Svc', 'srv-1', TYPE, dns({ RoutingPolicy: 'WEIGHTED' }), structuredClone(BASE), {
          changedProperties: new Set(['Description']),
        }),
    ],
  ])('no warning when %s', async (_label, run) => {
    await run();
    expect(warn()).not.toHaveBeenCalled();
  });

  // The state records the declared value, never applied, so the template-to-
  // state difference alone is not enough: AWS must still hold another value.
  it.each([
    [
      'a rollback (or a reverted template) going back to what AWS holds',
      () => provider.update('Svc', 'srv-1', TYPE, structuredClone(BASE), dns({ NamespaceId: 'ns-b', RoutingPolicy: 'WEIGHTED' })),
    ],
    [
      'a member added at the value AWS already holds',
      () =>
        provider.update('Svc', 'srv-1', TYPE, structuredClone(BASE), {
          ...BASE,
          DnsConfig: { DnsRecords: BASE.DnsConfig.DnsRecords },
        }),
    ],
    [
      'a recorded stand-in on the previous side, with the declared value live',
      () =>
        provider.update('Svc', 'srv-1', TYPE, structuredClone(BASE), {
          ...BASE,
          DnsConfig: { ...BASE.DnsConfig, NamespaceId: '{{resolve:ssm:/ns-id}}' },
        }),
    ],
  ])('no warning for %s', async (_label, run) => {
    await run();
    expect(warn()).not.toHaveBeenCalled();
  });

  it('confirms against the top-level NamespaceId when DnsConfig declares none', async () => {
    await provider.update(
      'Svc',
      'srv-1',
      TYPE,
      { ...BASE, NamespaceId: 'ns-a', DnsConfig: { DnsRecords: BASE.DnsConfig.DnsRecords, RoutingPolicy: 'MULTIVALUE' } },
      structuredClone(BASE),
      { changedProperties: new Set(['DnsConfig', 'NamespaceId']) }
    );
    expect(warn()).not.toHaveBeenCalled();
  });

  it('only the member AWS does not hold is named', async () => {
    live = { Id: 'srv-1', NamespaceId: 'ns-a', DnsConfig: { ...BASE.DnsConfig, RoutingPolicy: 'WEIGHTED' } };
    await provider.update(
      'Svc',
      'srv-1',
      TYPE,
      dns({ NamespaceId: 'ns-b', RoutingPolicy: 'WEIGHTED' }),
      structuredClone(BASE)
    );
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('DnsConfig.NamespaceId changed, but Cloud Map cannot change it');
  });

  it('a failed read-back keeps the warning, and the update still succeeds', async () => {
    live = new Error('throttled');
    const result = await provider.update('Svc', 'srv-1', TYPE, dns({ RoutingPolicy: 'WEIGHTED' }), structuredClone(BASE));
    expect(result).toMatchObject({ physicalId: 'srv-1', wasReplaced: false });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('DnsConfig.RoutingPolicy changed');
  });

  it('a failed UpdateService names nothing: the warning follows a successful update only', async () => {
    mockSend.mockImplementation(async () => {
      throw new Error('boom');
    });
    await expect(
      provider.update(
        'Svc',
        'srv-1',
        TYPE,
        { ...dns({ RoutingPolicy: 'WEIGHTED' }), Description: 'changed' },
        structuredClone(BASE)
      )
    ).rejects.toBeInstanceOf(ProvisioningError);
    expect(warn()).not.toHaveBeenCalled();
  });
});
