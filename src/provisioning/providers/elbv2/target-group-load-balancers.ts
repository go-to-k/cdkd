import {
  DescribeTargetGroupsCommand,
  type ElasticLoadBalancingV2Client,
} from '@aws-sdk/client-elastic-load-balancing-v2';

/**
 * go-to-k/cdkd#8021: a target group's `LoadBalancerArns` as ELBv2 reports it
 * NOW. A Listener or ListenerRule that forwards to the group attaches the load
 * balancer after the group's create, so a recorded copy would be the
 * create-time empty list; `Fn::GetAtt [TG, LoadBalancerArns]` is read live
 * (`isAlwaysLiveAttribute`) through this one read.
 *
 * `undefined` when the response lists no such group or the group carries no
 * `LoadBalancerArns` member; `[]` is a real answer (nothing attached). A failed
 * read throws, for the caller to refuse.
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
