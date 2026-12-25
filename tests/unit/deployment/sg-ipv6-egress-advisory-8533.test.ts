/**
 * go-to-k/cdkd#8533: a deploy names each security group an earlier cdkd left
 * holding AWS's `-1 ::/0` default egress although its template's
 * `SecurityGroupEgress` replaces it, read from the record alone (its drift
 * baseline holds the rule). A warning only: the deploy writes nothing to it,
 * as CloudFormation's update would not. Driven through `DeployEngine.deploy`
 * (`refuseUnsafePlan`) with the real `DiffCalculator` and a provider that
 * must not be called.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import {
  legacyIpv6EgressGroups,
  legacyIpv6EgressWarning,
  legacySeparateEgressWarning,
} from '../../../src/deployment/sg-ipv6-egress-advisory.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) } }),
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const REGION = 'us-east-1';
const STACK = 'sg-ipv6-advisory-stack';
const SG = 'AWS::EC2::SecurityGroup';
const NO_TRAFFIC = {
  CidrIp: '255.255.255.255/32',
  Description: 'Disallow all traffic',
  FromPort: 252,
  IpProtocol: 'icmp',
  ToPort: 86,
};
const V6_DEFAULT = { IpProtocol: '-1', CidrIpv6: '::/0' };
const V4_DEFAULT = { IpProtocol: '-1', CidrIp: '0.0.0.0/0' };
const DUAL_V6 = {
  CidrIpv6: '::/0',
  Description: 'Allow all outbound ipv6 traffic by default',
  IpProtocol: '-1',
};

const props = (egress?: unknown[]): Record<string, unknown> => ({
  GroupDescription: 'd',
  VpcId: 'vpc-1',
  ...(egress !== undefined && { SecurityGroupEgress: egress }),
});
const record = (declared?: unknown[], baseline?: unknown[]): ResourceState =>
  ({
    physicalId: 'sg-1',
    resourceType: SG,
    provisionedBy: 'sdk',
    properties: props(declared),
    ...(baseline !== undefined && {
      observedProperties: { ...props(declared), SecurityGroupEgress: baseline },
    }),
    attributes: { GroupId: 'sg-1' },
    dependencies: [],
  }) as ResourceState;

/** Each record shape and whether it is named. */
const CASES: Array<{ name: string; rec: ResourceState; named: boolean }> = [
  { name: 'declared egress, baseline holding ::/0', rec: record([NO_TRAFFIC], [NO_TRAFFIC, V6_DEFAULT]), named: true },
  { name: 'declared ::/0 rule', rec: record([NO_TRAFFIC, DUAL_V6], [NO_TRAFFIC, DUAL_V6]), named: false },
  { name: 'no baseline', rec: record([NO_TRAFFIC]), named: false },
  { name: 'IPv4-only baseline', rec: record([NO_TRAFFIC], [NO_TRAFFIC, V4_DEFAULT]), named: false },
  { name: 'all-traffic IPv4 declared, where AWS adds ::/0 itself', rec: record([V4_DEFAULT], [V4_DEFAULT, V6_DEFAULT]), named: false },
  {
    name: 'all-traffic IPv4 beside a narrower IPv6 rule',
    rec: record(
      [V4_DEFAULT, { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIpv6: '::/0' }],
      [V4_DEFAULT, V6_DEFAULT]
    ),
    named: true,
  },
  { name: 'no egress declared', rec: record(undefined, [V4_DEFAULT, V6_DEFAULT]), named: false },
  {
    name: 'a described ::/0 rule (accepted out of band, not the default)',
    rec: record([NO_TRAFFIC], [NO_TRAFFIC, { ...V6_DEFAULT, Description: 'ops' }]),
    named: false,
  },
];

function makeEngine(stateResources: Record<string, ResourceState>) {
  const provider = {
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
  };
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources: stateResources,
  };
  const engine = new DeployEngine(
    {
      getState: vi.fn().mockResolvedValue({ state: structuredClone(state), etag: 'e' }),
      saveState: vi.fn().mockResolvedValue('e2'),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
  return { engine, provider };
}

beforeEach(() => vi.clearAllMocks());

describe('legacyIpv6EgressGroups (go-to-k/cdkd#8533)', () => {
  it.each(CASES)('$name: named=$named', ({ rec, named }) => {
    expect(legacyIpv6EgressGroups({ resources: { Sg: rec } })).toEqual(named ? ['Sg'] : []);
  });

  it('names the cause and a drift revert of the stack (top-level for a nested one)', () => {
    const text = legacyIpv6EgressWarning('Sg', 'Parent~Child');
    expect(text).toContain('SecurityGroup Sg');
    expect(text).toContain('::/0');
    expect(text).toContain("'cdkd drift Parent --revert'");
    expect(text).toContain('every drifted resource of the stack');
  });
});

describe('a Cloud Control group (go-to-k/cdkd#8533)', () => {
  it('gets the AWS revoke and a baseline refresh, not a drift revert its group refuses', () => {
    const text = legacyIpv6EgressWarning('Sg', 'Parent~Child', {
      physicalId: 'sg-0abc',
      provisionedBy: 'cc-api',
      resourceType: SG,
    });
    expect(text).toContain('aws ec2 revoke-security-group-egress --group-id sg-0abc');
    expect(text).toContain('CidrIpv6=::/0');
    expect(text).toContain('cdkd state refresh-observed Parent');
    expect(text).not.toContain('--revert');
  });

  it('a deploy names it with that remedy', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().warn as ReturnType<typeof vi.fn>;
    const rec = { ...CASES[0]!.rec, provisionedBy: 'cc-api' as const };
    const { engine } = makeEngine({ Sg: rec });
    await engine.deploy(STACK, { Resources: { Sg: { Type: SG, Properties: rec.properties } } });
    const warned = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('IPv6'));
    expect(warned).toEqual([legacyIpv6EgressWarning('Sg', STACK, rec)]);
    expect(warned[0]).toContain('revoke-security-group-egress');
  });
});

it('a deploy warns about a default its separate egress rules replace (go-to-k/cdkd#8915)', async () => {
  const { getLogger } = await import('../../../src/utils/logger.js');
  const warn = getLogger().warn as ReturnType<typeof vi.fn>;
  const Sg = record(undefined, [V4_DEFAULT]);
  const rule = { GroupId: 'sg-1', IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' };
  const Https = {
    ...record(),
    resourceType: 'AWS::EC2::SecurityGroupEgress',
    physicalId: 'sgr-1',
    properties: rule,
  } as ResourceState;
  const { engine } = makeEngine({ Sg, Https });
  await engine.deploy(STACK, {
    Resources: {
      Sg: { Type: SG, Properties: Sg.properties },
      Https: { Type: 'AWS::EC2::SecurityGroupEgress', Properties: rule },
    },
  });
  expect(warn.mock.calls.map((c) => String(c[0]))).toContain(
    legacySeparateEgressWarning('Sg', STACK, Sg)
  );
});

describe('a deploy warns, and writes nothing (go-to-k/cdkd#8533)', () => {
  it.each(CASES)('$name: warned=$named, no provider call', async ({ rec, named }) => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = getLogger().warn as ReturnType<typeof vi.fn>;
    const { engine, provider } = makeEngine({ Sg: rec });
    const template: CloudFormationTemplate = {
      Resources: { Sg: { Type: SG, Properties: rec.properties } },
    };
    await engine.deploy(STACK, template);
    const warned = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('IPv6'));
    expect(warned).toEqual(named ? [legacyIpv6EgressWarning('Sg', STACK, rec)] : []);
    expect(provider.update).not.toHaveBeenCalled();
    expect(provider.create).not.toHaveBeenCalled();
  });
});
