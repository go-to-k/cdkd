import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import type { DirectDelete } from '../write-only-delete-parameters.js';
import { deleteThenWaitGone, statusOrGone } from './direct-delete-wait.js';

function declaredFalse(value: unknown): boolean {
  return value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
}

function isProxyMode(properties: Record<string, unknown> | undefined): boolean {
  const endpoint = properties?.['VpcEndpoint'];
  return endpoint !== null && typeof endpoint === 'object' && !Array.isArray(endpoint);
}

export const networkFirewallKeepNatGateways: DirectDelete = {
  applies: (properties) =>
    isProxyMode(properties) && declaredFalse(properties?.['DeleteAssociatedNatGateways']),
  run: async ({ region, physicalId, logger }) => {
    const { NetworkFirewallClient, DeleteFirewallCommand, DescribeFirewallCommand } =
      await import('@aws-sdk/client-network-firewall');
    const client = new NetworkFirewallClient({ ...ambientClientDefaults(), region });
    try {
      await deleteThenWaitGone({
        what: `Network Firewall firewall ${physicalId}`,
        resourceType: 'AWS::NetworkFirewall::Firewall',
        logger,
        remove: () =>
          client.send(
            new DeleteFirewallCommand({
              FirewallArn: physicalId,
              DeleteAssociatedNatGateways: false,
            })
          ),
        status: () =>
          statusOrGone(async () => {
            const response = await client.send(
              new DescribeFirewallCommand({ FirewallArn: physicalId })
            );
            return { status: response.FirewallStatus?.Status };
          }, ['ResourceNotFoundException']),
      });
    } finally {
      client.destroy();
    }
  },
};
