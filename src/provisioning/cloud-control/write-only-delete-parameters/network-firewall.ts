import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import type { DirectDelete } from '../write-only-delete-parameters.js';
import { deleteThenWaitGone, statusOrGone } from './direct-delete-wait.js';

/** A CloudFormation boolean the template declared `false` (`"false"` from a parameter). */
function declaredFalse(value: unknown): boolean {
  return value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
}

/** A proxy-mode firewall: its record declares the `VpcEndpoint` block that makes one. */
function isProxyMode(properties: Record<string, unknown> | undefined): boolean {
  const endpoint = properties?.['VpcEndpoint'];
  return endpoint !== null && typeof endpoint === 'object' && !Array.isArray(endpoint);
}

/**
 * `AWS::NetworkFirewall::Firewall` `DeleteAssociatedNatGateways: false`
 * (go-to-k/cdkd#7617): a proxy-mode firewall's NAT gateways, which Network
 * Firewall created from `NatGatewayCreateMappings`, are kept and keep
 * working. Cloud Control's delete hands the handler no value, and the handler
 * then applies the schema default `true` and deletes them, so the template's
 * `false` is sent here with `DeleteFirewall`. `true` and an absent value are
 * that same default and keep the Cloud Control delete. The Cloud Control
 * identifier is the firewall ARN; the firewall reads `DELETING` until it is
 * gone.
 */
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
