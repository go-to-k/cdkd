import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { importOne } from '../../../src/cli/commands/import/import-one.js';
import { planOrphanAdoption } from '../../../src/deployment/orphan-adoption.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

const smithyClient = Object.getPrototypeOf(S3Client.prototype) as {
  send: (command: object) => Promise<unknown>;
};
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const LISTENER = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2';
const PROPAGATION = 'AWS::EC2::VPNGatewayRoutePropagation';
const CERTIFICATE = 'AWS::ElasticLoadBalancingV2::ListenerCertificate';
const elsewhere = { 'Fn::ImportValue': 'shared' };

describe.each([
  [PROPAGATION, 'VpnGatewayId', { RouteTableIds: ['rtb-1'] }, elsewhere],
  [PROPAGATION, 'RouteTableIds', { VpnGatewayId: 'vgw-1' }, [elsewhere]],
  [CERTIFICATE, 'ListenerArn', { Certificates: [{ CertificateArn: 'c' }] }, elsewhere],
  [CERTIFICATE, 'Certificates', { ListenerArn: LISTENER }, [{ CertificateArn: elsewhere }]],
] as const)('import of %s with a %s from another stack', (type, property, rest, value) => {
  afterEach(() => vi.restoreAllMocks());

  it('fails the row with the cause and asks AWS nothing', async () => {
    const send = vi.spyOn(smithyClient, 'send');
    const row = await importOne({
      logicalId: 'R',
      resource: { Type: type, Properties: { ...rest, [property]: value } },
      stackName: 'S',
      region: 'us-east-1',
      providerRegistry: registry,
      override: 'id',
      overrides: new Map([['R', 'id']]),
      overrideFromCloudFormation: true,
    });
    expect(row.outcome).toBe('failed');
    expect(row.reason).toContain(`${property} ${JSON.stringify(value)} is not known as`);
    expect(row.reason).toContain(`write the literal value of ${property} in the template`);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the record a rollback left while its parent is masked', async () => {
    const send = vi.spyOn(smithyClient, 'send');
    const masked = JSON.parse(JSON.stringify(value).replace(/\{"Fn::ImportValue":"shared"\}/, '"***"'));
    const plan = await planOrphanAdoption({
      records: [
        {
          logicalId: 'R',
          orphanedAt: 1,
          state: { physicalId: 'id', resourceType: type, properties: { ...rest, [property]: masked } },
        } as never,
      ],
      managedLogicalIds: new Set(),
      template: { Resources: {} },
      stackName: 'S',
      region: 'us-east-1',
      getProvider: (t) => registry.getProvider(t),
      nameProperties: () => [],
      readSiblingClaims: async () => new Set(),
      logger: { debug: () => {} },
    });
    expect(plan.remaining.map((r) => r.logicalId)).toEqual(['R']);
    expect(send).not.toHaveBeenCalled();
  });
});
