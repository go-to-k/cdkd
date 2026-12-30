import { EC2Client, DescribeSecurityGroupsCommand, type SecurityGroup } from '@aws-sdk/client-ec2';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

/** Both families, as in the CDK CLI: `true` makes the construct drop added egress rules. */
function allowsAllEgress(sg: SecurityGroup): boolean {
  const all = (sg.IpPermissionsEgress ?? []).filter((perm) => perm.IpProtocol === '-1');
  return (
    all.some((perm) => perm.IpRanges?.some((r) => r.CidrIp === '0.0.0.0/0')) &&
    all.some((perm) => perm.Ipv6Ranges?.some((r) => r.CidrIpv6 === '::/0'))
  );
}

export class SecurityGroupContextProvider implements ContextProvider {
  private logger = getLogger().child('SecurityGroupContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const region = (props['region'] as string) || this.awsConfig?.region;
    const securityGroupId = props['securityGroupId'] as string | undefined;
    const securityGroupName = props['securityGroupName'] as string | undefined;
    const vpcId = props['vpcId'] as string | undefined;

    this.logger.debug(
      `Looking up security group (id: ${securityGroupId}, name: ${securityGroupName}, region: ${region})`
    );

    if (Boolean(securityGroupId) === Boolean(securityGroupName)) {
      throw new Error(
        'Security group lookup: specify exactly one of securityGroupId and securityGroupName'
      );
    }

    const client = new EC2Client({ ...lookupClientConfig(props, this.awsConfig, credentials) });

    try {
      const filters = [];
      if (securityGroupName) {
        filters.push({ Name: 'group-name', Values: [securityGroupName] });
      }
      if (vpcId) {
        filters.push({ Name: 'vpc-id', Values: [vpcId] });
      }

      const response = await client.send(
        new DescribeSecurityGroupsCommand({
          ...(filters.length > 0 && { Filters: filters }),
          ...(securityGroupId && { GroupIds: [securityGroupId] }),
        })
      );

      const groups = response.SecurityGroups ?? [];
      if (groups.length === 0) {
        throw new Error(
          `No security group found (id: ${securityGroupId}, name: ${securityGroupName})`
        );
      }

      if (groups.length > 1) {
        throw new Error(
          `Multiple security groups found (name: ${securityGroupName}): ` +
            `${groups.map((g) => g.GroupId).join(', ')}. Look it up by ID, or pass the VPC it is in`
        );
      }

      const sg = groups[0]!;
      this.logger.debug(`Resolved security group: ${sg.GroupId}`);

      return {
        securityGroupId: sg.GroupId,
        allowAllOutbound: allowsAllEgress(sg),
      };
    } finally {
      client.destroy();
    }
  }
}
