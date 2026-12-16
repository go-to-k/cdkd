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
 * - `measured-kept`: live reads returned the list in the order sent (an
 *   unsorted one), through every read route; the evidence says whether a
 *   reordering update was read too. Stays positional, though an id- or
 *   ARN-shaped list is still sorted by the shared id sort (`drift-normalize.ts`).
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
export type PositionalListVerdict =
  | 'measured-unordered'
  | 'measured-kept'
  | 'order-significant'
  | 'unmeasured';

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
  // go-to-k/cdkd#8442 (us-east-1, 2026-12-16): one HTTPS listener created by
  // CreateListener then reordered by ModifyListener, one created by Cloud
  // Control; each list read through DescribeListeners and Cloud Control
  // GetResource. Each action's `Order` is what ELBv2 acts on, so the action
  // list is a set whose elements stay compared whole.
  'AWS::ElasticLoadBalancingV2::Listener': {
    'Certificates[]': {
      verdict: 'unmeasured',
      evidence:
        "not measured; the list never has two elements to reorder: Cloud Control's create refused two (\"Up to '1' certificate ARNs can be specified\"), and a certificate AddListenerCertificates adds is not read into it",
    },
    'DefaultActions[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8430, #8442: authenticate-oidc (Order 1), fixed-response (Order 2) read fixed-response first; fixed-response (2), jwt-validation (1) sent to Cloud Control and forward (2), jwt-validation (1) sent to ModifyListener each read jwt-validation first, through both reads',
    },
    'DefaultActions.ForwardConfig.TargetGroups[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8442: a weighted forward sent tg-z, tg-a read tg-a, tg-z through both reads',
    },
    'DefaultActions.JwtValidationConfig.AdditionalClaims[]': {
      verdict: 'measured-kept',
      evidence:
        'go-to-k/cdkd#8442: zzgroups, aaclient, mmscope read as sent, and mmscope, zzgroups, aaclient as sent after ModifyListener, through both reads',
    },
    'DefaultActions.JwtValidationConfig.AdditionalClaims.Values[]': {
      verdict: 'measured-kept',
      evidence:
        'go-to-k/cdkd#8442: zeta, alpha, mu and write, read, admin read as sent, and mu, zeta, alpha and admin, write, read as sent after ModifyListener, through both reads',
    },
  },
  // go-to-k/cdkd#8442 (us-east-1, 2026-12-16): a rule created by Cloud Control,
  // read through DescribeRules and GetResource. Its `Actions` and a weighted
  // forward's `TargetGroups` are schema-unordered already.
  'AWS::ElasticLoadBalancingV2::ListenerRule': {
    'Actions.JwtValidationConfig.AdditionalClaims[]': {
      verdict: 'measured-kept',
      evidence:
        'go-to-k/cdkd#8442: zzgroups, aaclient read as sent through both reads after a Cloud Control create; no reordering update measured',
    },
    'Actions.JwtValidationConfig.AdditionalClaims.Values[]': {
      verdict: 'measured-kept',
      evidence:
        'go-to-k/cdkd#8442: zeta, alpha, mu read as sent through both reads after a Cloud Control create; no reordering update measured',
    },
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

/**
 * go-to-k/cdkd#8144: lists the schema leaves UNMARKED (neither
 * `insertionOrder: false` nor `uniqueItems: true`) whose order a live
 * measurement showed AWS does not keep, so drift compares them as sets. Only
 * measured rows live here, each naming what was sent, what was read and when.
 *
 * A type gets a row set here only after every unmarked array of its schema is
 * decided: `positional-list-classification.test.ts` reads the registry's
 * property-shape capture and fails on an array path of a listed type that is
 * neither a row here nor one of the test's recorded decisions (an id or tag
 * list the comparator already sorts, a list the read model never fills).
 */
export const UNMARKED_UNORDERED_LISTS: Readonly<
  Record<string, Readonly<Record<string, PositionalListRow>>>
> = {
  'AWS::ElasticLoadBalancing::LoadBalancer': {
    'Listeners[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8144 (us-east-1, 2026-12-12): created with listeners 80, 443; Cloud Control and DescribeLoadBalancers read 443, 80, and 80, 443 after the handler re-created them',
    },
    'Listeners.PolicyNames[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8144 (us-east-1, 2026-12-12): SetLoadBalancerPoliciesOfListener sent zzc, custom; both reads returned custom, zzc',
    },
    'Policies[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8144 (us-east-1, 2026-12-12): policies created custom, pp, pk, bsa, custom2, reftrue; Cloud Control read reftrue, custom2, bsa, pk, pp, custom',
    },
    'Policies.Attributes[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8144 (us-east-1, 2026-12-12): an SSL policy created with ECDHE-RSA-AES128-GCM-SHA256 then Protocol-TLSv1.2; Cloud Control read Protocol-TLSv1.2 (index 3) before ECDHE-RSA-AES128-GCM-SHA256 (index 6)',
    },
    'LBCookieStickinessPolicy[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8144 (us-east-1, 2026-12-12): created stl, zzc, aac; Cloud Control read aac, zzc, stl',
    },
    'AppCookieStickinessPolicy[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8144 (us-east-1, 2026-12-12): created zza, aaa; Cloud Control read aaa, zza',
    },
    'AvailabilityZones[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8144 (us-east-1, 2026-12-12): created in us-east-1a, then EnableAvailabilityZonesForLoadBalancer sent us-east-1c, us-east-1b; both reads returned us-east-1a, us-east-1b, us-east-1c',
    },
  },
};

/** Each type's `measured-unordered` paths, the lists drift compares as sets. */
export function measuredUnorderedPathsOf(resourceType: string): readonly string[] {
  const out: string[] = [];
  for (const table of [POSITIONAL_LIST_CLASSIFICATION, UNMARKED_UNORDERED_LISTS]) {
    if (!Object.hasOwn(table, resourceType)) continue;
    const rows = table[resourceType]!;
    out.push(...Object.keys(rows).filter((path) => rows[path]!.verdict === 'measured-unordered'));
  }
  return out;
}
