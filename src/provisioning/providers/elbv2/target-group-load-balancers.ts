import {
  DescribeTargetGroupsCommand,
  type ElasticLoadBalancingV2Client,
} from '@aws-sdk/client-elastic-load-balancing-v2';

/**
 * Read live: listeners attach the load balancer after group create. `[]` is real; `undefined` is
 * unknown.
 */
export async function readTargetGroupLoadBalancerArns(
  client: ElasticLoadBalancingV2Client,
  targetGroupArn: string
): Promise<string[] | undefined> {
  const response = await client.send(
    new DescribeTargetGroupsCommand({ TargetGroupArns: [targetGroupArn] })
  );
  const group = response.TargetGroups?.find((g) => g.TargetGroupArn === targetGroupArn);
  if (group?.LoadBalancerArns === undefined) return undefined;
  return [...group.LoadBalancerArns];
}
