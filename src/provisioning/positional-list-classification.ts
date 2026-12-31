/**
 * `uniqueItems` says nothing about order: each verdict needs a live measurement or a reasoned
 * decision. No imports.
 */
export type PositionalListVerdict =
  | 'measured-unordered'
  | 'measured-kept'
  | 'order-significant'
  | 'unmeasured';

export interface PositionalListRow {
  readonly verdict: PositionalListVerdict;
  readonly evidence: string;
  readonly literalId?: 'Id';
}

const UNMEASURED: PositionalListRow = { verdict: 'unmeasured', evidence: 'not measured' };

const INVENTORY_FIELDS: PositionalListRow = {
  verdict: 'measured-kept',
  evidence:
    'go-to-k/cdkd#9746: both bucket types returned Size, LastModifiedDate and then the reverse on List and Get after an order-only CloudFormation update',
};

const S3_CONFIGURATIONS: PositionalListRow = {
  verdict: 'measured-unordered',
  literalId: 'Id',
  evidence:
    'go-to-k/cdkd#9717: all four ListBucket configuration APIs returned alpha, zulu after writes in zulu, alpha order',
};

const DIRECTORY_CONFIGURATIONS: PositionalListRow = {
  verdict: 'measured-unordered',
  literalId: 'Id',
  evidence:
    'go-to-k/cdkd#9746: ListBucketMetricsConfigurations and ListBucketInventoryConfigurations returned alpha, zulu after the directory bucket update sent zulu, alpha',
};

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
  'AWS::S3::Bucket': {
    'AnalyticsConfigurations[]': S3_CONFIGURATIONS,
    'AnalyticsConfigurations.TagFilters[]': UNMEASURED,
    'BucketEncryption.ServerSideEncryptionConfiguration[]': UNMEASURED,
    'BucketEncryption.ServerSideEncryptionConfiguration.BlockedEncryptionTypes.EncryptionType[]':
      UNMEASURED,
    'CorsConfiguration.CorsRules[]': {
      verdict: 'order-significant',
      evidence: 'S3 uses the first matching CORS rule',
    },
    'CorsConfiguration.CorsRules.AllowedHeaders[]': UNMEASURED,
    'CorsConfiguration.CorsRules.AllowedMethods[]': UNMEASURED,
    'CorsConfiguration.CorsRules.AllowedOrigins[]': UNMEASURED,
    'CorsConfiguration.CorsRules.ExposedHeaders[]': UNMEASURED,
    'IntelligentTieringConfigurations[]': S3_CONFIGURATIONS,
    'IntelligentTieringConfigurations.TagFilters[]': UNMEASURED,
    'IntelligentTieringConfigurations.Tierings[]': UNMEASURED,
    'InventoryConfigurations[]': S3_CONFIGURATIONS,
    'InventoryConfigurations.OptionalFields[]': INVENTORY_FIELDS,
    'LifecycleConfiguration.Rules[]': UNMEASURED,
    'LifecycleConfiguration.Rules.NoncurrentVersionTransitions[]': UNMEASURED,
    'LifecycleConfiguration.Rules.TagFilters[]': UNMEASURED,
    'LifecycleConfiguration.Rules.Transitions[]': UNMEASURED,
    'MetricsConfigurations[]': S3_CONFIGURATIONS,
    'MetricsConfigurations.TagFilters[]': UNMEASURED,
    'NotificationConfiguration.LambdaConfigurations[]': UNMEASURED,
    'NotificationConfiguration.QueueConfigurations[]': UNMEASURED,
    'NotificationConfiguration.TopicConfigurations[]': UNMEASURED,
    'OwnershipControls.Rules[]': UNMEASURED,
    'ReplicationConfiguration.Rules[]': UNMEASURED,
    'ReplicationConfiguration.Rules.Filter.And.TagFilters[]': UNMEASURED,
  },
  'AWS::S3Express::DirectoryBucket': {
    'BucketEncryption.ServerSideEncryptionConfiguration[]': UNMEASURED,
    'InventoryConfigurations[]': DIRECTORY_CONFIGURATIONS,
    'InventoryConfigurations.OptionalFields[]': INVENTORY_FIELDS,
    'LifecycleConfiguration.Rules[]': UNMEASURED,
    'MetricsConfigurations[]': DIRECTORY_CONFIGURATIONS,
  },
};

export const UNMARKED_UNORDERED_LISTS: Readonly<
  Record<string, Readonly<Record<string, PositionalListRow>>>
> = {
  'AWS::EC2::PrefixList': {
    'Entries[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#9607 (us-east-1, 2026-12-28): recorded a, b; read b, a after a was removed and added back',
    },
  },
  'AWS::GlobalAccelerator::EndpointGroup': {
    'EndpointConfigurations[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#9857 (us-west-2 API, 2026-12-30): two endpoints sent in both orders with three pairs of weights; all six reads returned one order',
    },
    'PortOverrides[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#9857 (us-west-2 API, 2026-12-30): sent listener ports 443, 80, 8000 and then 8000, 80, 443; both read 8000, 443, 80, through Cloud Control too',
    },
  },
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
  'AWS::CloudFront::CachePolicy': {
    'CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.CookiesConfig.Cookies[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent session, lang, ab; three reads returned ab, session, lang',
    },
    'CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.HeadersConfig.Headers[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent X-Zeta, X-Alpha, Accept, Origin; three reads returned Origin, X-Zeta, Accept, X-Alpha',
    },
    'CachePolicyConfig.ParametersInCacheKeyAndForwardedToOrigin.QueryStringsConfig.QueryStrings[]':
      {
        verdict: 'measured-unordered',
        evidence:
          'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent session, lang, ab; three reads returned ab, session, lang',
      },
  },
  'AWS::CloudFront::OriginRequestPolicy': {
    'OriginRequestPolicyConfig.CookiesConfig.Cookies[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent session, lang, ab; three reads returned ab, session, lang',
    },
    'OriginRequestPolicyConfig.HeadersConfig.Headers[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent X-Zeta, X-Alpha, Accept, Origin; three reads returned Origin, X-Zeta, Accept, X-Alpha',
    },
    'OriginRequestPolicyConfig.QueryStringsConfig.QueryStrings[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent session, lang, ab; three reads returned ab, session, lang',
    },
  },
  'AWS::Cognito::UserPoolClient': {
    'AllowedOAuthFlows[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent implicit, code; read code, implicit',
    },
    'AllowedOAuthScopes[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent rs/w, profile, openid, email, rs/a; read email, openid, profile, rs/a, rs/w',
    },
    'CallbackURLs[]': {
      verdict: 'measured-unordered',
      evidence: 'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent the z, a, m hosts; read a, m, z',
    },
    'ExplicitAuthFlows[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent USER_SRP, CUSTOM, REFRESH_TOKEN; read CUSTOM, REFRESH_TOKEN, USER_SRP',
    },
    'LogoutURLs[]': {
      verdict: 'measured-unordered',
      evidence: 'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent the z, a, m hosts; read a, m, z',
    },
    'ReadAttributes[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent profile, email, address; read address, email, profile',
    },
    'SupportedIdentityProviders[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent Google, COGNITO, Facebook; three reads returned COGNITO, Facebook, Google',
    },
    'WriteAttributes[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent profile, email, birthdate; read birthdate, email, profile',
    },
  },
  'AWS::Cognito::UserPoolResourceServer': {
    'Scopes[]': {
      verdict: 'measured-unordered',
      evidence: 'go-to-k/cdkd#8994 (us-east-1, 2026-12-23): sent w, m, a; read a, w, m',
    },
  },
  'AWS::WAFv2::IPSet': {
    'Addresses[]': {
      verdict: 'measured-unordered',
      evidence:
        'go-to-k/cdkd#8997 (us-east-2, 2026-12-23): sent 192.0.2.0/24, 198.51.100.0/24; read 198.51.100.0/24, 192.0.2.0/24',
    },
  },
};

export function literalConfigurationId(
  resourceType: string | undefined,
  key: string
): 'Id' | undefined {
  return resourceType === undefined
    ? undefined
    : POSITIONAL_LIST_CLASSIFICATION[resourceType]?.[`${key}[]`]?.literalId;
}

function pathsWithVerdict(
  resourceType: string,
  verdicts: readonly PositionalListVerdict[]
): readonly string[] {
  const out: string[] = [];
  for (const table of [POSITIONAL_LIST_CLASSIFICATION, UNMARKED_UNORDERED_LISTS]) {
    if (!Object.hasOwn(table, resourceType)) continue;
    const rows = table[resourceType]!;
    out.push(...Object.keys(rows).filter((path) => verdicts.includes(rows[path]!.verdict)));
  }
  return out;
}

export const measuredUnorderedPathsOf = (resourceType: string): readonly string[] =>
  pathsWithVerdict(resourceType, ['measured-unordered']);

/** The lists AWS keeps in the order sent, or acts on in order. */
export const orderedPathsOf = (resourceType: string): readonly string[] =>
  pathsWithVerdict(resourceType, ['measured-kept', 'order-significant']);
