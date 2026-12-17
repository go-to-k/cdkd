/**
 * How `cdkd drift --revert` puts back a property that was UNSET when cdkd
 * recorded the resource and is set in AWS now (go-to-k/cdkd#8280), per route,
 * resource type and top-level key, as MEASURED on real AWS: the value set out
 * of band, the revert's own `update()` call made (or the Cloud Control patch
 * sent), and the key read back.
 *
 * - `reset-by-operation`: the key sent ABSENT resets it. On an SDK provider its
 *   `update()` removal path calls the service's own reset (Lambda
 *   `DeleteFunctionConcurrency`, an SQS attribute cleared, ...); on Cloud
 *   Control the `remove` patch's handler does.
 * - `reset-by-value`: the key sent as `value` reads back as unset (API
 *   Gateway clears a REST API's description when it is patched to `""`).
 * - `irreversible`: AWS has no unset state to return to (`reason` says why);
 *   the revert refuses the resource with that reason.
 *
 * A pair with no row here may still reset by a measured rule kept elsewhere
 * (`unsetRevertVerdictOf`): a Cloud Control `reset` row of
 * `CC_TOP_LEVEL_REMOVALS`, or a key the SDK provider's
 * `getDriftAbsentMeansDefaultKeys` names. Every other pair of the population
 * is listed in `scripts/unset-revert-unmeasured-baseline.txt` and keeps the
 * refusal (`tests/unit/provisioning/unset-revert-verdicts-population-8280.test.ts`).
 * Add a row only from a measurement, never from documentation, and only for
 * an update path that writes the key alone (a per-attribute call, a patch, a
 * dedicated reset): an update that REPLACES the whole resource configuration
 * resets any setting cdkd does not read back, so such a row also needs every
 * member of that call's input to be read
 * (`tests/unit/provisioning/unset-revert-full-replace-8280.test.ts`). A
 * schedule's `UpdateSchedule` takes `ActionAfterCompletion`, which the read
 * does not return, so its `Description` stays in the baseline although the
 * key itself was measured to clear (#8280 review).
 */

/** What a measured revert of an unset-at-capture key does. */
export type UnsetRevertVerdict =
  | {
      readonly verdict: 'reset-by-operation';
      readonly measuredOn: string;
      readonly evidence: string;
    }
  | {
      readonly verdict: 'reset-by-value';
      readonly value: unknown;
      readonly measuredOn: string;
      readonly evidence: string;
    }
  | {
      readonly verdict: 'irreversible';
      readonly reason: string;
      readonly measuredOn: string;
      readonly evidence: string;
    };

/** The route a record is read and written through. */
export type UnsetRevertRoute = 'cc-api' | 'sdk';

const M = { measuredOn: '2026-12-14', evidence: '#8280' } as const;
const BY_OPERATION: UnsetRevertVerdict = { ...M, verdict: 'reset-by-operation' };
const BY_OPERATION_8283: UnsetRevertVerdict = {
  measuredOn: '2026-12-14',
  evidence: '#8283',
  verdict: 'reset-by-operation',
};
const BY_EMPTY_STRING: UnsetRevertVerdict = { ...M, verdict: 'reset-by-value', value: '' };
/** Measured on both routes: removal leaves the bucket `Suspended`. */
const S3_VERSIONING: UnsetRevertVerdict = {
  ...M,
  verdict: 'irreversible',
  reason:
    'S3 cannot turn versioning off once it has been enabled; removing it leaves the bucket Suspended, not unset',
};

/**
 * go-to-k/cdkd#8448: create-only on an EMR cluster. A throwaway emr-7.14.0
 * cluster read `Configurations`, `KerberosAttributes` and
 * `MonitoringConfiguration` back as `RunJobFlow` set them (`SessionEnabled`
 * was refused for the account and read `false`; `PlacementGroupConfigs` read
 * empty on one master: those two rest on the schema's create-only list). The
 * cluster's update calls (`ModifyCluster` takes only `StepConcurrencyLevel`
 * and `ExtendedSupport`; `SetTerminationProtection`, `SetVisibleToAllUsers`,
 * `SetKeepJobFlowAliveWhenNoSteps`, the policy and tag calls) take none of
 * them; `update()` refuses a change to one as a replacement.
 */
const EMR_CREATE_ONLY: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8448',
  verdict: 'irreversible',
  reason:
    'EMR fixes it when the cluster is created and no EMR call changes or removes it afterwards; only a replacement puts the recorded value back',
};

/**
 * go-to-k/cdkd#8448: an ExtendedS3 stream's UpdateDestination to each of
 * these destinations was refused (a switch inside the Elasticsearch /
 * OpenSearch family was not measured: it stays refused, the fail-safe
 * direction); no Firehose call changes a stream's source.
 */
const M_8448 = { measuredOn: '2026-12-17', evidence: '#8448' } as const;
const FIREHOSE_OPENSEARCH_SWITCH: UnsetRevertVerdict = {
  ...M_8448,
  verdict: 'irreversible',
  reason:
    'Firehose refuses a destination-type change between the Elasticsearch / Amazonopensearchservice / AmazonOpenSearchServerless family and a destination outside it (measured); a switch within the family was not measured and is refused regardless, so the destination the stream was recorded with is not put back in place',
};
const FIREHOSE_SOURCE: UnsetRevertVerdict = {
  ...M_8448,
  verdict: 'irreversible',
  reason:
    "Firehose has no call that changes a delivery stream's source, so the source the stream was recorded with cannot be put back in place",
};

const MICROVM_REBUILT_WITHOUT: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8527',
  verdict: 'reset-by-operation',
};

const ECS_SERVICE_CLEARED: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8545',
  verdict: 'reset-by-operation',
};

/**
 * go-to-k/cdkd#8545: each ECS update's tag diff (`applyTagDiff`) untags the
 * keys the desired side lacks; on a throwaway cluster, service and task
 * definition, tags set out of band and untagged left `ListTagsForResource`
 * with none.
 */
const ECS_UNTAGGED: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8545',
  verdict: 'reset-by-operation',
};

/**
 * go-to-k/cdkd#8552: `[]` clears each list. The value is required for
 * `PlacementConstraints` / `PlacementStrategies`: `updateService` sends
 * nothing for a removed one (CloudFormation keeps it, #5004). For
 * `LoadBalancers` / `ServiceRegistries` either verdict sends `[]` on a drift
 * revert (`withKeptServiceRemovals` keeps a removal only outside one, #7538).
 * Measured on throwaway services created with none, each set out of band and
 * then sent `[]`, `DescribeServices` reading `[]`: an ALB target group and a
 * Cloud Map service (HTTP namespace) on a Fargate service at desiredCount 0,
 * so the claim is that read, and the revert does not wait for the rollout
 * (#5571); a `distinctInstance` constraint and an AZ `spread` strategy on an
 * EC2-launch-type service at desiredCount 0 with AZ rebalancing ENABLED (the
 * default, under which ECS takes no other strategy).
 */
const ECS_SERVICE_EMPTY_LIST: UnsetRevertVerdict = {
  measuredOn: '2026-12-17',
  evidence: '#8552',
  verdict: 'reset-by-value',
  value: [],
};

/**
 * go-to-k/cdkd#8568 review: Object Lock, once enabled on a bucket, has no
 * call that turns it off. Measured us-east-1 on a throwaway versioned bucket:
 * `PutObjectLockConfiguration` `ObjectLockEnabled=Enabled` succeeded, a Put of
 * `{}` was refused (MalformedXML), and the read stayed `Enabled`.
 */
const S3_OBJECT_LOCK: UnsetRevertVerdict = {
  measuredOn: '2026-12-18',
  evidence: '#8568',
  verdict: 'irreversible',
  reason: 'S3 cannot turn Object Lock off once it has been enabled on a bucket',
};

/** The measured rows, by route, then type, then top-level key. */
export const UNSET_REVERT_VERDICTS: Readonly<
  Record<UnsetRevertRoute, ReadonlyMap<string, Readonly<Record<string, UnsetRevertVerdict>>>>
> = {
  'cc-api': new Map<string, Readonly<Record<string, UnsetRevertVerdict>>>([
    ['AWS::S3::Bucket', { VersioningConfiguration: S3_VERSIONING }],
  ]),
  sdk: new Map<string, Readonly<Record<string, UnsetRevertVerdict>>>([
    [
      'AWS::S3::Bucket',
      { VersioningConfiguration: S3_VERSIONING, ObjectLockConfiguration: S3_OBJECT_LOCK },
    ],
    [
      'AWS::KinesisFirehose::DeliveryStream',
      {
        SnowflakeDestinationConfiguration: {
          verdict: 'irreversible',
          reason:
            'Firehose refuses a destination-type change to or from Snowflake, so the destination the stream was recorded with cannot be put back in place',
          measuredOn: '2026-12-17',
          evidence: '#8458',
        },
        ElasticsearchDestinationConfiguration: FIREHOSE_OPENSEARCH_SWITCH,
        AmazonopensearchserviceDestinationConfiguration: FIREHOSE_OPENSEARCH_SWITCH,
        AmazonOpenSearchServerlessDestinationConfiguration: FIREHOSE_OPENSEARCH_SWITCH,
        IcebergDestinationConfiguration: {
          verdict: 'irreversible',
          reason:
            'Firehose refuses a destination-type change to or from Iceberg, so the destination the stream was recorded with cannot be put back in place',
          ...M_8448,
        },
        KinesisStreamSourceConfiguration: FIREHOSE_SOURCE,
        MSKSourceConfiguration: FIREHOSE_SOURCE,
      },
    ],
    [
      'AWS::EMR::Cluster',
      {
        Configurations: EMR_CREATE_ONLY,
        KerberosAttributes: EMR_CREATE_ONLY,
        MonitoringConfiguration: EMR_CREATE_ONLY,
        PlacementGroupConfigs: EMR_CREATE_ONLY,
        SessionEnabled: EMR_CREATE_ONLY,
      },
    ],
    // go-to-k/cdkd#8448, each on a throwaway resource: `UpdateCluster` with
    // `serviceConnectDefaults: { namespace: "" }` left DescribeClusters with
    // no default namespace.
    [
      'AWS::ECS::Cluster',
      {
        ServiceConnectDefaults: { ...M_8448, verdict: 'reset-by-value', value: { Namespace: '' } },
        Tags: ECS_UNTAGGED,
      },
    ],
    // The period exists only while rotation is on. Sent as KMS's default 365:
    // with `EnableKeyRotation` reverted to false, `DisableKeyRotation` removes
    // it (GetKeyRotationStatus then had no period); with rotation kept on (a
    // capture that read no period although rotation was declared),
    // `EnableKeyRotation` with 365 on a rotating key read back 365, the
    // schema default drift does not report.
    [
      'AWS::KMS::Key',
      { RotationPeriodInDays: { ...M_8448, verdict: 'reset-by-value', value: 365 } },
    ],
    // `DeleteRouteRequestParameter` per key: GetRoute then had none.
    [
      'AWS::ApiGatewayV2::Route',
      { RequestParameters: { ...M_8448, verdict: 'reset-by-operation' } },
    ],
    // `DeleteDeliveryDestinationPolicy`: the policy read answered `{ policy: {} }`.
    [
      'AWS::Logs::DeliveryDestination',
      { DeliveryDestinationPolicy: { ...M_8448, verdict: 'reset-by-operation' } },
    ],
    // go-to-k/cdkd#8527, on a throwaway image: `UpdateMicrovmImage` builds a
    // new version from the request alone, and the revert's request (the live
    // read with the keys left out, `environmentVariables: {}`) built one whose
    // `GetMicrovmImageVersion` lacked each key (`KmsKeyIdentifier`, its own
    // evidence: the integ's Phase 1d rebuild without the key read back no
    // `kmsKeyIdentifier`). Every other request member
    // is read back (`unset-revert-full-replace-8280.test.ts`).
    [
      'AWS::Lambda::MicrovmImage',
      {
        Description: MICROVM_REBUILT_WITHOUT,
        AdditionalOsCapabilities: MICROVM_REBUILT_WITHOUT,
        Hooks: MICROVM_REBUILT_WITHOUT,
        EnvironmentVariables: MICROVM_REBUILT_WITHOUT,
        KmsKeyIdentifier: {
          measuredOn: '2026-12-17',
          evidence: 'lambda-microvm-image integ Phase 1d (#5825)',
          verdict: 'reset-by-operation',
        },
      },
    ],
    // go-to-k/cdkd#8545, on a throwaway Fargate service created with none of
    // them: each set out of band was cleared from the PRIMARY deployment by
    // the update's removal path (`{enabled: false}` / `[]`, a volume's with
    // the task definition reverted in the same `UpdateService`; with the task
    // definition unchanged ECS refuses `[]`, and `updateService` refuses that
    // revert first).
    [
      'AWS::ECS::Service',
      {
        ServiceConnectConfiguration: ECS_SERVICE_CLEARED,
        VolumeConfigurations: ECS_SERVICE_CLEARED,
        VpcLatticeConfigurations: ECS_SERVICE_CLEARED,
        Tags: ECS_UNTAGGED,
        LoadBalancers: ECS_SERVICE_EMPTY_LIST,
        ServiceRegistries: ECS_SERVICE_EMPTY_LIST,
        PlacementConstraints: ECS_SERVICE_EMPTY_LIST,
        PlacementStrategies: ECS_SERVICE_EMPTY_LIST,
      },
    ],
    ['AWS::ECS::TaskDefinition', { Tags: ECS_UNTAGGED }],
    ['AWS::SQS::Queue', { RedriveAllowPolicy: BY_OPERATION }],
    ['AWS::SNS::Subscription', { FilterPolicy: BY_OPERATION }],
    ['AWS::Lambda::Function', { ReservedConcurrentExecutions: BY_OPERATION }],
    ['AWS::ECR::Repository', { LifecyclePolicy: BY_OPERATION }],
    // Full-replace updates (`PutMetricAlarm`, `PutRule`) whose every input
    // member the provider reads back, so nothing unread is reset
    // (`unset-revert-full-replace-8280.test.ts`).
    ['AWS::CloudWatch::Alarm', { DatapointsToAlarm: BY_OPERATION }],
    // The rule reads back `Description: ""`, an unset spelling.
    ['AWS::Events::Rule', { Description: BY_OPERATION }],
    ['AWS::EC2::SecurityGroup', { Tags: BY_OPERATION }],
    // go-to-k/cdkd#8283: tag lists written by a tag diff (`UntagUser`,
    // `DeleteTags`) the post-write capture no longer drops.
    ['AWS::IAM::User', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::VPC', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::Subnet', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::InternetGateway', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::NatGateway', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::RouteTable', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::NetworkAcl', { Tags: BY_OPERATION_8283 }],
    ['AWS::EC2::EIP', { Tags: BY_OPERATION_8283 }],
    // PR #8389: the removal path's PutVectorBucketLogging with an empty
    // status turned logging off (GetVectorBucketLogging answered `{}`).
    [
      'AWS::S3Vectors::VectorBucket',
      {
        LoggingConfiguration: {
          measuredOn: '2026-12-16',
          evidence: '#8389',
          verdict: 'reset-by-operation',
        },
      },
    ],
    // A removed scalar is left as it is (CloudFormation parity); patched to
    // "" API Gateway clears it.
    [
      'AWS::ApiGateway::RestApi',
      { Description: BY_EMPTY_STRING, MinimumCompressionSize: BY_EMPTY_STRING },
    ],
  ]),
};

/** The measured row for (route, type, key), if any. Pure. */
export function measuredUnsetRevertVerdict(
  route: UnsetRevertRoute,
  resourceType: string,
  key: string
): UnsetRevertVerdict | undefined {
  const rows = UNSET_REVERT_VERDICTS[route].get(resourceType);
  return rows !== undefined && Object.hasOwn(rows, key) ? rows[key] : undefined;
}
