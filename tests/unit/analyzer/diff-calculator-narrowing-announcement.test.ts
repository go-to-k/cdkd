import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { childLogger } = vi.hoisted(() => ({
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: { send: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: childLogger.debug,
    info: childLogger.info,
    warn: childLogger.warn,
    error: childLogger.error,
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { makeCanonicalizePropertiesFn } from '../../../src/provisioning/canonicalize-properties.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

describe('DiffCalculator narrowing announcement is LOSSY-only (#1633)', () => {
  const provider = new EC2Provider();
  const canonicalize = makeCanonicalizePropertiesFn({
    hasProvider: () => true,
    getProvider: () => provider,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    childLogger.child.mockReturnValue(childLogger);
  });

  const stateOf = (resourceType: string, properties: Record<string, unknown>): StackState =>
    ({
      version: 3,
      region: 'us-east-1',
      stackName: 's',
      resources: { R: { physicalId: 'p-1', resourceType, properties, attributes: {} } },
      outputs: {},
      lastModified: 0,
    }) as unknown as StackState;

  const templateOf = (
    resourceType: string,
    properties: Record<string, unknown>
  ): CloudFormationTemplate => ({ Resources: { R: { Type: resourceType, Properties: properties } } });

  const narrowingWarnings = (): string[] =>
    childLogger.warn.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('cannot be sent as declared'));

  it('WARNS and names the dropped key when a narrowing DISCARDS one (Route, #1591)', async () => {
    await new DiffCalculator().calculateDiff(
      stateOf('AWS::EC2::Route', { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/16' }),
      templateOf('AWS::EC2::Route', {
        RouteTableId: 'rtb-1',
        DestinationCidrBlock: '10.0.0.0/16',
        DestinationIpv6CidrBlock: '::/0',
      }),
      undefined,
      canonicalize
    );

    const warnings = narrowingWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('DestinationIpv6CidrBlock');
  });

  it('does NOT warn when the narrowing only REWRITES a value (SecurityGroupIngress, #1633)', async () => {
    await new DiffCalculator().calculateDiff(
      stateOf('AWS::EC2::SecurityGroupIngress', { GroupId: 'sg-1', IpProtocol: '-1' }),
      templateOf('AWS::EC2::SecurityGroupIngress', { GroupId: 'sg-1', IpProtocol: -1 }),
      undefined,
      canonicalize
    );

    expect(narrowingWarnings()).toEqual([]);
  });

  it('the rewritten-value case still compares EQUAL — silence is not a skipped diff', async () => {
    const changes = await new DiffCalculator().calculateDiff(
      stateOf('AWS::EC2::SecurityGroupIngress', { GroupId: 'sg-1', IpProtocol: '-1' }),
      templateOf('AWS::EC2::SecurityGroupIngress', { GroupId: 'sg-1', IpProtocol: -1 }),
      undefined,
      canonicalize
    );

    expect(changes.get('R')?.changeType).toBe('NO_CHANGE');
  });

  it('no canonicalizer at all means no announcement', async () => {
    await new DiffCalculator().calculateDiff(
      stateOf('AWS::EC2::Route', { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/16' }),
      templateOf('AWS::EC2::Route', {
        RouteTableId: 'rtb-1',
        DestinationCidrBlock: '10.0.0.0/16',
        DestinationIpv6CidrBlock: '::/0',
      })
    );

    expect(narrowingWarnings()).toEqual([]);
  });

  it('WARNS and names a dropped declared key named after an Object.prototype member', async () => {
    let sawDeclaredConstructor = false;
    const dropConstructor = (_type: string, props: Record<string, unknown>) => {
      if (Object.hasOwn(props, 'constructor')) sawDeclaredConstructor = true;
      const out = { ...props };
      delete out['constructor'];
      return out;
    };
    await new DiffCalculator().calculateDiff(
      stateOf('AWS::EC2::Route', { RouteTableId: 'rtb-1' }),
      templateOf('AWS::EC2::Route', { RouteTableId: 'rtb-1', constructor: 'x' }),
      undefined,
      dropConstructor
    );

    expect(sawDeclaredConstructor).toBe(true);
    const warnings = narrowingWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('(constructor)');
  });
});
