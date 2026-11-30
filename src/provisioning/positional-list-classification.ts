/**
 * The classified positional lists (go-to-k/cdkd#7414): arrays the registry
 * schema leaves positional (no `insertionOrder: false`) while marking them
 * `uniqueItems: true`, each a list a service MAY return in its own order.
 * `uniqueItems` alone says nothing about order (`AWS::Lambda::Function`
 * `ImageConfig.Command` carries it and is a command line), so each verdict
 * here is a live measurement or a reasoned decision, never a schema rule:
 *
 * - `measured-unordered`: a live read returned the list in an order other than
 *   the one sent. `registryDriftUnorderedPaths` compares it as a set.
 * - `order-significant`: AWS acts on the order. Stays positional.
 * - `unmeasured`: not measured yet. Stays positional, so a reorder reports
 *   drift rather than being hidden.
 *
 * A type with a row lists EVERY positional `uniqueItems` path its schema has
 * (`tests/fixtures/cfn-registry-positional-set-paths.json`, captured by the
 * weekly schema refresh); `positional-list-classification.test.ts` fails on a
 * captured path the type's row leaves out and on a row the capture no longer
 * has, so a schema change on a measured type is looked at. Paths are leaf-only,
 * in the drift normalizer's spelling. A LEAF: no imports.
 */
export type PositionalListVerdict = 'measured-unordered' | 'order-significant' | 'unmeasured';

export interface PositionalListRow {
  readonly verdict: PositionalListVerdict;
  /** What a reader needs to trust the verdict: the measurement, or the reason. */
  readonly evidence: string;
}

const UNMEASURED: PositionalListRow = { verdict: 'unmeasured', evidence: 'not measured' };

export const POSITIONAL_LIST_CLASSIFICATION: Readonly<
  Record<string, Readonly<Record<string, PositionalListRow>>>
> = {
  'AWS::CodeDeploy::DeploymentGroup': {
    'AlarmConfiguration.Alarms[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#7412: sent zz-a, aa-b, mm-c, bb-d; GetDeploymentGroup read zz-a, bb-d, aa-b, mm-c four times',
    },
    'AutoRollbackConfiguration.Events[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#7412: three reads, three orders; CloudFormation drift detection reports the group IN_SYNC',
    },
    'AutoScalingGroups[]': UNMEASURED,
    'ECSServices[]': UNMEASURED,
    'Ec2TagFilters[]': UNMEASURED,
    'Ec2TagSet.Ec2TagSetList[]': UNMEASURED,
    'Ec2TagSet.Ec2TagSetList.Ec2TagGroup[]': UNMEASURED,
    'LoadBalancerInfo.ElbInfoList[]': UNMEASURED,
    'LoadBalancerInfo.TargetGroupInfoList[]': UNMEASURED,
    'LoadBalancerInfo.TargetGroupPairInfoList[]': UNMEASURED,
    'LoadBalancerInfo.TargetGroupPairInfoList.ProdTrafficRoute.ListenerArns[]': UNMEASURED,
    'LoadBalancerInfo.TargetGroupPairInfoList.TargetGroups[]': UNMEASURED,
    'LoadBalancerInfo.TargetGroupPairInfoList.TestTrafficRoute.ListenerArns[]': UNMEASURED,
    'OnPremisesInstanceTagFilters[]': UNMEASURED,
    'OnPremisesTagSet.OnPremisesTagSetList[]': UNMEASURED,
    'OnPremisesTagSet.OnPremisesTagSetList.OnPremisesTagGroup[]': UNMEASURED,
    'TriggerConfigurations[]': UNMEASURED,
    'TriggerConfigurations.TriggerEvents[]': UNMEASURED,
  },
  'AWS::Lambda::Function': {
    'Architectures[]': {
      verdict: 'unmeasured',
      evidence:
        'not measured; Lambda accepts exactly one architecture, so the list never has two elements to reorder',
    },
    'ImageConfig.Command[]': {
      verdict: 'order-significant',
      evidence: "the container's command line: each element is an argument in order",
    },
    'ImageConfig.EntryPoint[]': {
      verdict: 'order-significant',
      evidence: "the container's entry point: each element is an argument in order",
    },
  },
};

/** Each type's `measured-unordered` paths, the lists drift compares as sets. */
export function measuredUnorderedPathsOf(resourceType: string): readonly string[] {
  if (!Object.hasOwn(POSITIONAL_LIST_CLASSIFICATION, resourceType)) return [];
  const rows = POSITIONAL_LIST_CLASSIFICATION[resourceType]!;
  return Object.keys(rows).filter((path) => rows[path]!.verdict === 'measured-unordered');
}
