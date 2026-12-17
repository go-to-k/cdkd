import { describe, expect, it, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8510: the AWS::ECS::Service read-back helpers
// (`src/provisioning/providers/ecs/service-readback.ts`) and the Role
// revert refusal, on the shapes measured in us-east-1 (2026-12-17).

const mockSend = vi.fn();
vi.mock('@aws-sdk/client-ecs', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    ECSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});
const warned = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (msg: string) => warned.push(msg),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => childLogger, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import {
  canonicalizeServiceDriftPair,
  deploymentConfigsToCfn,
  primaryDeploymentOf,
  resetNotReadWarnings,
  roleReadback,
  sameServiceRole,
  withoutServiceConnectFills,
} from '../../../src/provisioning/providers/ecs/service-readback.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::ECS::Service';
const NS_ARN = 'arn:aws:servicediscovery:us-east-1:123456789012:namespace/ns-abc';
const CLUSTER = 'arn:aws:ecs:us-east-1:123456789012:cluster/c1';

beforeEach(() => {
  mockSend.mockReset();
  warned.length = 0;
  resetNotReadWarnings();
});

describe('primaryDeploymentOf / deploymentConfigsToCfn', () => {
  it('takes the one deployment not reported ACTIVE or INACTIVE, and none without exactly one', () => {
    const primary = { id: 'ecs-svc/2', status: 'PRIMARY' };
    expect(primaryDeploymentOf([{ id: 'ecs-svc/1', status: 'ACTIVE' }, primary])).toBe(primary);
    expect(primaryDeploymentOf([])).toBeUndefined();
    expect(primaryDeploymentOf(undefined)).toBeUndefined();
    expect(primaryDeploymentOf([{ status: 'ACTIVE' }])).toBeUndefined();
    // An unreported status does not exclude a deployment (go-to-k/cdkd#7462).
    const unreported = { id: 'ecs-svc/3' };
    expect(primaryDeploymentOf([{ id: 'ecs-svc/1', status: 'INACTIVE' }, unreported])).toBe(unreported);
    // A deployment AWS reports PRIMARY wins over one with no status.
    expect(primaryDeploymentOf([unreported, primary])).toBe(primary);
    expect(primaryDeploymentOf([primary, { id: 'ecs-svc/4', status: 'PRIMARY' }])).toBeUndefined();
  });

  it('a superseded DRAINING deployment beside the new PRIMARY is not a second primary (go-to-k/cdkd#8554)', () => {
    // Measured us-east-1, 2026-12-18: two updates in quick succession on a
    // service with tasks requested.
    const primary = { id: 'ecs-svc/6571913910336057615', status: 'PRIMARY' };
    const deployments = [
      primary,
      { id: 'ecs-svc/2747586765227931511', status: 'ACTIVE' },
      { id: 'ecs-svc/8819463388243075533', status: 'ACTIVE' },
      { id: 'ecs-svc/2249639900884213895', status: 'DRAINING' },
    ];
    expect(primaryDeploymentOf(deployments)).toBe(primary);
    // With no PRIMARY reported, DRAINING is excluded like ACTIVE.
    const unreported = { id: 'ecs-svc/9' };
    expect(primaryDeploymentOf([unreported, { id: 'ecs-svc/8', status: 'DRAINING' }])).toBe(unreported);
  });

  it('maps to CFn shape, keeps LogConfiguration.Options verbatim, and reads a missing declared block as cleared', () => {
    const primary = {
      status: 'PRIMARY',
      serviceConnectConfiguration: {
        enabled: true,
        logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-group': 'g' } },
      },
      vpcLatticeConfigurations: [{ roleArn: 'r', targetGroupArn: 't', portName: 'web' }],
    };
    const mapped = {
      ServiceConnectConfiguration: {
        Enabled: true,
        LogConfiguration: { LogDriver: 'awslogs', Options: { 'awslogs-group': 'g' } },
      },
      VpcLatticeConfigurations: [{ RoleArn: 'r', TargetGroupArn: 't', PortName: 'web' }],
    };
    expect(deploymentConfigsToCfn(primary, { VolumeConfigurations: [] })).toEqual({
      ...mapped,
      VolumeConfigurations: [],
    });
    // go-to-k/cdkd#8545: an undeclared member the deployment holds none of is left out.
    expect(deploymentConfigsToCfn(primary)).toEqual(mapped);
    // Measured: `{enabled: false}` reads absent on the deployment.
    const declared = { ServiceConnectConfiguration: { Enabled: true } };
    expect(deploymentConfigsToCfn({ status: 'PRIMARY' }, declared)['ServiceConnectConfiguration']).toEqual({
      Enabled: false,
    });
    expect(deploymentConfigsToCfn({ status: 'PRIMARY' })).toEqual({});
    expect(
      deploymentConfigsToCfn({ status: 'PRIMARY', serviceConnectConfiguration: { enabled: false } })
    ).toEqual({});
  });
});

describe('sameServiceRole / roleReadback', () => {
  const ARN = 'arn:aws:iam::123456789012:role/team/svc-role';
  it('a role name, with or without its path, names the ARN ending in it', () => {
    expect(sameServiceRole(ARN, 'svc-role')).toBe(true);
    expect(sameServiceRole('team/svc-role', ARN)).toBe(true);
    expect(sameServiceRole(ARN, ARN)).toBe(true);
    expect(sameServiceRole(ARN, 'other')).toBe(false);
    // Two ARNs of one account name one role whatever their paths.
    expect(sameServiceRole(ARN, 'arn:aws:iam::123456789012:role/svc-role')).toBe(true);
    expect(sameServiceRole(ARN, 'arn:aws:iam::other-account:role/team/svc-role')).toBe(false);
    expect(sameServiceRole(ARN, 'arn:aws:iam::123456789012:role/team/other')).toBe(false);
    expect(sameServiceRole('arn:aws:iam::123456789012:user/svc-role', 'svc-role')).toBe(false);
  });
  it('reads the declared spelling for the same role, the ARN for another, nothing when undeclared', () => {
    expect(roleReadback(ARN, 'svc-role')).toBe('svc-role');
    expect(roleReadback(ARN, 'other')).toBe(ARN);
    expect(roleReadback(ARN, undefined)).toBeUndefined();
    expect(roleReadback(undefined, 'svc-role')).toBeUndefined();
  });
});

describe('withoutServiceConnectFills', () => {
  const read = (dns: string) => ({
    Enabled: true,
    Namespace: NS_ARN,
    Services: [{ PortName: 'web', DiscoveryName: 'web', ClientAliases: [{ Port: 80, DnsName: dns }] }],
  });
  it('drops the discovery and DNS names ECS fills, whatever namespace name an ARN hides', () => {
    expect(
      withoutServiceConnectFills(read('web.ns.local'), {
        Enabled: true,
        Namespace: NS_ARN,
        Services: [{ PortName: 'web', ClientAliases: [{ Port: 80 }] }],
      })
    ).toEqual({ Enabled: true, Namespace: NS_ARN, Services: [{ PortName: 'web', ClientAliases: [{ Port: 80 }] }] });
  });
  it('keeps a DNS name not under the discovery name when the namespace is an ARN or undeclared', () => {
    for (const ns of [NS_ARN, undefined]) {
      const declared = {
        Enabled: true,
        ...(ns !== undefined && { Namespace: ns }),
        Services: [{ PortName: 'web', ClientAliases: [{ Port: 80 }] }],
      };
      expect(
        (withoutServiceConnectFills(read('api.ns.local'), declared) as { Services: unknown[] }).Services
      ).toEqual([{ PortName: 'web', ClientAliases: [{ Port: 80, DnsName: 'api.ns.local' }] }]);
    }
  });
  it('keeps a DNS name that is not the fill for a declared namespace name, and every declared member', () => {
    const declared = {
      Enabled: true,
      Namespace: 'ns.local',
      Services: [{ PortName: 'web', ClientAliases: [{ Port: 80 }] }],
    };
    const value = { ...read('api.other'), Namespace: 'ns.local' };
    expect(
      (withoutServiceConnectFills(value, declared) as { Services: unknown[] }).Services
    ).toEqual([{ PortName: 'web', ClientAliases: [{ Port: 80, DnsName: 'api.other' }] }]);
    const declaresAll = {
      ...declared,
      Services: [{ PortName: 'web', DiscoveryName: 'web', ClientAliases: [{ Port: 80, DnsName: 'web.ns.local' }] }],
    };
    const full = { ...read('web.ns.local'), Namespace: 'ns.local' };
    expect(withoutServiceConnectFills(full, declaresAll)).toBe(full);
  });
});

describe('canonicalizeServiceDriftPair', () => {
  const declared = {
    ServiceConnectConfiguration: { Enabled: true, Services: [{ PortName: 'web', ClientAliases: [{ Port: 80 }] }] },
    VolumeConfigurations: [{ Name: 'ebs', ManagedEBSVolume: { RoleArn: 'r', SizeInGiB: 1 } }],
    Monitoring: { MetricConfigurations: [] },
  };
  const aws = {
    ServiceConnectConfiguration: {
      Enabled: true,
      Namespace: NS_ARN,
      Services: [{ PortName: 'web', DiscoveryName: 'web', ClientAliases: [{ Port: 80, DnsName: 'web.x' }] }],
    },
    VolumeConfigurations: [{ Name: 'ebs', ManagedEBSVolume: { RoleArn: 'r', SizeInGiB: 1, FilesystemType: 'xfs' } }],
  };
  it('completes a legacy baseline from the template and drops the fills on both sides', () => {
    const pair = canonicalizeServiceDriftPair({}, aws, declared);
    expect(pair.aws['ServiceConnectConfiguration']).toEqual(declared.ServiceConnectConfiguration);
    expect(pair.aws['VolumeConfigurations']).toEqual(declared.VolumeConfigurations);
    expect(pair.baseline['ServiceConnectConfiguration']).toEqual(declared.ServiceConnectConfiguration);
    // Monitoring was not read (a failed revision read): not compared on this read.
    expect(pair.aws['Monitoring']).toEqual(pair.baseline['Monitoring']);
  });
  it('compares a declared disabled Service Connect on Enabled only (a disabled one reads {Enabled: false})', () => {
    const props = { ServiceConnectConfiguration: { Enabled: false, Namespace: 'ns.local' } };
    const pair = canonicalizeServiceDriftPair(
      { ServiceConnectConfiguration: props.ServiceConnectConfiguration },
      { ServiceConnectConfiguration: { Enabled: false } },
      props
    );
    expect(pair.baseline['ServiceConnectConfiguration']).toEqual(pair.aws['ServiceConnectConfiguration']);
    const asText = { ServiceConnectConfiguration: { Enabled: 'false', Namespace: 'ns.local' } };
    const textPair = canonicalizeServiceDriftPair(
      { ServiceConnectConfiguration: asText.ServiceConnectConfiguration },
      { ServiceConnectConfiguration: { Enabled: false } },
      asText
    );
    expect(textPair.aws['ServiceConnectConfiguration']).toEqual({ Enabled: false });
    expect(textPair.baseline['ServiceConnectConfiguration']).toEqual({ Enabled: false });
    // CFn reads a boolean string in any case.
    const upper = { ServiceConnectConfiguration: { Enabled: 'FALSE', Namespace: 'ns.local' } };
    const upperPair = canonicalizeServiceDriftPair(
      { ServiceConnectConfiguration: upper.ServiceConnectConfiguration },
      { ServiceConnectConfiguration: { Enabled: false } },
      upper
    );
    expect(upperPair.baseline['ServiceConnectConfiguration']).toEqual({ Enabled: false });
    // Enabled out of band is still reported.
    const enabled = canonicalizeServiceDriftPair(
      {},
      { ServiceConnectConfiguration: { Enabled: true, Namespace: 'ns.local' } },
      props
    );
    expect(enabled.aws['ServiceConnectConfiguration']).not.toEqual(
      enabled.baseline['ServiceConnectConfiguration']
    );
  });
  it('keeps an undeclared member that is not a fill, so an out-of-band addition is reported', () => {
    const added = {
      ...aws,
      VolumeConfigurations: [
        { Name: 'ebs', ManagedEBSVolume: { RoleArn: 'r', SizeInGiB: 1, FilesystemType: 'ext4' } },
      ],
    };
    expect(canonicalizeServiceDriftPair({}, added, declared).aws['VolumeConfigurations']).toEqual(
      added.VolumeConfigurations
    );
  });
});

describe('ECSProvider service readback calls (go-to-k/cdkd#8510)', () => {
  const service = (extra: Record<string, unknown>) => ({
    services: [{ serviceName: 'svc', status: 'ACTIVE', clusterArn: CLUSTER, ...extra }],
  });

  it('reads nothing from deployments a service without a PRIMARY one has (CODE_DEPLOY task sets)', async () => {
    mockSend.mockResolvedValueOnce(service({ deployments: [] }));
    const read = (await new ECSProvider().readCurrentState(`${CLUSTER}|svc`, 'Svc', TYPE, {
      ServiceConnectConfiguration: { Enabled: true },
    })) as Record<string, unknown>;
    expect(read).not.toHaveProperty('ServiceConnectConfiguration');
    expect(read).not.toHaveProperty('VolumeConfigurations');
  });

  it('leaves the revision members out, with a warning, when none of several current revisions matches the PRIMARY deployment', async () => {
    mockSend.mockResolvedValueOnce(
      service({
        deployments: [{ id: 'ecs-svc/9', status: 'PRIMARY' }],
        currentServiceRevisions: [
          { arn: 'arn:aws:ecs:us-east-1:1:service-revision/c1/svc/8' },
          { arn: 'arn:aws:ecs:us-east-1:1:service-revision/c1/svc/7' },
        ],
      })
    );
    const read = (await new ECSProvider().readCurrentState(`${CLUSTER}|svc`, 'Svc', TYPE, {
      GatewayConnectors: [],
    })) as Record<string, unknown>;
    expect(read).not.toHaveProperty('GatewayConnectors');
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(warned.join('\n')).toMatch(/GatewayConnectors not read \(no current service revision/);
  });

  it('never reads another deployment\'s revision for a PRIMARY deployment that matches none', async () => {
    mockSend.mockResolvedValueOnce(
      service({
        deployments: [{ id: 'ecs-svc/9', status: 'PRIMARY' }],
        currentServiceRevisions: [{ arn: 'arn:aws:ecs:us-east-1:1:service-revision/c1/svc/8' }],
      })
    );
    const read = (await new ECSProvider().readCurrentState(`${CLUSTER}|svc`, 'Svc', TYPE, {
      Monitoring: { MetricConfigurations: [] },
    })) as Record<string, unknown>;
    expect(read).not.toHaveProperty('Monitoring');
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('reads the only current revision of a service with no PRIMARY deployment (CODE_DEPLOY task sets)', async () => {
    const rev = 'arn:aws:ecs:us-east-1:1:service-revision/c1/svc/5';
    mockSend
      .mockResolvedValueOnce(service({ deployments: [], currentServiceRevisions: [{ arn: rev }] }))
      .mockResolvedValueOnce({
        serviceRevisions: [
          {
            serviceRevisionArn: rev,
            monitoring: { metricConfigurations: [{ metricNames: ['CPUUtilization'], resolutionSeconds: 60 }] },
          },
        ],
      });
    const read = (await new ECSProvider().readCurrentState(`${CLUSTER}|svc`, 'Svc', TYPE, {
      Monitoring: { MetricConfigurations: [] },
    })) as Record<string, unknown>;
    expect(read['Monitoring']).toEqual({
      MetricConfigurations: [{ MetricNames: ['CPUUtilization'], ResolutionSeconds: 60 }],
    });
    expect(read).not.toHaveProperty('ServiceConnectConfiguration');
  });

  it('warns once per service and cause in a run', async () => {
    const answer = service({ deployments: [{ id: 'ecs-svc/9', status: 'PRIMARY' }], currentServiceRevisions: [] });
    mockSend.mockResolvedValue(answer);
    for (let i = 0; i < 2; i++) {
      await new ECSProvider().readCurrentState(`${CLUSTER}|svc`, 'Svc', TYPE, { GatewayConnectors: [] });
    }
    expect(warned.filter((w) => w.includes('GatewayConnectors not read'))).toHaveLength(1);
  });

  it('reads a declared GatewayConnectors, and a revision without one as cleared', async () => {
    const rev = 'arn:aws:ecs:us-east-1:1:service-revision/c1/svc/9';
    mockSend
      .mockResolvedValueOnce(
        service({ deployments: [{ id: 'ecs-svc/9', status: 'PRIMARY' }], currentServiceRevisions: [{ arn: rev }] })
      )
      .mockResolvedValueOnce({
        serviceRevisions: [
          { serviceRevisionArn: `${rev}0`, gatewayConnectors: [{ portName: 'other' }] },
          {
            serviceRevisionArn: rev,
            gatewayConnectors: [
              { portName: 'web', filters: { accessTypes: ['PUBLIC'] }, healthCheck: { healthCheckPath: '/h' } },
            ],
          },
        ],
      });
    const props = { GatewayConnectors: [{ PortName: 'web' }], Monitoring: { MetricConfigurations: [] } };
    const read = (await new ECSProvider().readCurrentState(`${CLUSTER}|svc`, 'Svc', TYPE, props)) as Record<
      string,
      unknown
    >;
    expect(read['GatewayConnectors']).toEqual([
      { PortName: 'web', Filters: { AccessTypes: ['PUBLIC'] }, HealthCheck: { HealthCheckPath: '/h' } },
    ]);
    expect(read['Monitoring']).toEqual({ MetricConfigurations: [] });
  });
});

describe('getDriftUnorderedPaths (go-to-k/cdkd#8510)', () => {
  it('compares a gateway connector\'s AccessTypes as a set, as the update gate does', () => {
    expect(new ECSProvider().getDriftUnorderedPaths(TYPE)).toEqual(['GatewayConnectors.Filters.AccessTypes']);
    expect(new ECSProvider().getDriftUnorderedPaths('AWS::ECS::Cluster')).toEqual([]);
  });
});

describe('Role on drift --revert (go-to-k/cdkd#8510)', () => {
  const props = (role: string) => ({ Cluster: CLUSTER, ServiceName: 'svc', Role: role });
  it('refuses another role before any call; the same role under another spelling passes', async () => {
    const provider = new ECSProvider();
    await expect(
      provider.update('Svc', `${CLUSTER}|svc`, TYPE, props('svc-role'), props('arn:aws:iam::1:role/other'), {
        desiredFromAwsReadback: true,
      })
    ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(mockSend).not.toHaveBeenCalled();

    mockSend.mockResolvedValue({ service: { deployments: [] } });

    await provider.update('Svc', `${CLUSTER}|svc`, TYPE, props('svc-role'), props('arn:aws:iam::1:role/svc-role'), {
      desiredFromAwsReadback: true,
    });
  });
});
