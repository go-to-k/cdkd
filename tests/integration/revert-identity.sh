# Keep this a flat file: every dir under tests/integration/ counts as a fixture. Run
# revert_identity_verify before other checks, with a literal row count.

_revert_identity_cdkd_cmd() {
  if [ -n "${CDKD:-}" ]; then
    printf '%s' "${CDKD}"
  elif [ -n "${CLI:-}" ]; then
    printf '%s' "${CLI}"
  elif [ -n "${LOCAL_DIST:-}" ]; then
    printf 'node %s' "${LOCAL_DIST}"
  else
    return 1
  fi
}

_revert_identity_aws() {
  AWS_CLI_AUTO_PROMPT=off AWS_PAGER= aws "$@" --output text
}

# Prints <class>:<identity>; returns 2 for a type with no probe, 1 for a failed or empty read. ctx
# "-" means none.
_revert_identity_probe() {
  local type="$1" pid="$2" region="$3" ctx="${4:--}" cls="" val="" rc=0
  [ "${ctx}" = "-" ] && ctx=""
  case "${type}" in
    AWS::IAM::Role)
      cls=unique; val="$(_revert_identity_aws iam get-role --role-name "${pid}" --query 'Role.RoleId')" || rc=$? ;;
    AWS::IAM::InstanceProfile)
      cls=unique; val="$(_revert_identity_aws iam get-instance-profile --instance-profile-name "${pid}" --query 'InstanceProfile.InstanceProfileId')" || rc=$? ;;
    AWS::IAM::User)
      cls=unique; val="$(_revert_identity_aws iam get-user --user-name "${pid}" --query 'User.UserId')" || rc=$? ;;
    AWS::IAM::Group)
      cls=unique; val="$(_revert_identity_aws iam get-group --group-name "${pid}" --query 'Group.GroupId')" || rc=$? ;;
    AWS::CloudFront::Function)
      cls=unique; val="$(_revert_identity_aws cloudfront describe-function --name "${pid##*/}" --stage LIVE --query 'FunctionSummary.FunctionMetadata.CreatedTime')" || rc=$? ;;
    AWS::Events::EventBus)
      cls=unique; val="$(_revert_identity_aws events describe-event-bus --region "${region}" --name "${pid}" --query 'CreationTime')" || rc=$? ;;
    AWS::Route53::HostedZone)
      cls=unique; val="$(_revert_identity_aws route53 get-hosted-zone --id "${pid}" --query 'HostedZone.CallerReference')" || rc=$? ;;
    AWS::AccessAnalyzer::Analyzer)
      cls=unique; val="$(_revert_identity_aws accessanalyzer get-analyzer --region "${region}" --analyzer-name "${pid##*/}" --query 'analyzer.createdAt')" || rc=$? ;;
    AWS::KinesisFirehose::DeliveryStream)
      cls=unique; val="$(_revert_identity_aws firehose describe-delivery-stream --region "${region}" --delivery-stream-name "${pid}" --query 'DeliveryStreamDescription.CreateTimestamp')" || rc=$? ;;
    AWS::IAM::ManagedPolicy)
      cls=unique; val="$(_revert_identity_aws iam get-policy --policy-arn "${pid}" --query 'Policy.PolicyId')" || rc=$? ;;
    AWS::DynamoDB::Table)
      cls=unique; val="$(_revert_identity_aws dynamodb describe-table --region "${region}" --table-name "${pid}" --query 'Table.TableId')" || rc=$? ;;
    AWS::DynamoDB::GlobalTable)
      # Each replica has its own TableId and a revert can drop and re-add one, so read every
      # recorded region.
      cls=unique; val="$(
        for r in $(printf '%s' "${ctx:-${region}}" | tr ',' ' '); do
          id="$(_revert_identity_aws dynamodb describe-table --region "${r}" --table-name "${pid}" --query 'Table.TableId')" || exit 1
          [ -n "${id}" ] && [ "${id}" != None ] || exit 1
          printf '%s=%s,' "${r}" "${id}"
        done
      )" || rc=$? ;;
    AWS::SecretsManager::Secret)
      # CreatedDate survives delete + RestoreSecret (same secret) but not delete + create.
      # DescribeSecret never reads the value.
      cls=unique; val="$(_revert_identity_aws secretsmanager describe-secret --region "${region}" --secret-id "${pid}" --query 'CreatedDate')" || rc=$? ;;
    AWS::ECR::Repository)
      cls=unique; val="$(_revert_identity_aws ecr describe-repositories --region "${region}" --repository-names "${pid}" --query 'repositories[0].createdAt')" || rc=$? ;;
    AWS::ApiGatewayV2::Api)
      cls=unique; val="$(_revert_identity_aws apigatewayv2 get-api --region "${region}" --api-id "${pid}" --query 'CreatedDate')" || rc=$? ;;
    AWS::ApiGatewayV2::Stage)
      cls=unique; val="$(_revert_identity_aws apigatewayv2 get-stage --region "${region}" --api-id "${ctx:?no ApiId}" --stage-name "${pid}" --query 'CreatedDate')" || rc=$? ;;
    AWS::Location::Tracker)
      cls=unique; val="$(_revert_identity_aws location describe-tracker --region "${region}" --tracker-name "${pid}" --query 'CreateTime')" || rc=$? ;;
    AWS::Location::GeofenceCollection)
      cls=unique; val="$(_revert_identity_aws location describe-geofence-collection --region "${region}" --collection-name "${pid}" --query 'CreateTime')" || rc=$? ;;
    AWS::Glue::Job)
      cls=unique; val="$(_revert_identity_aws glue get-job --region "${region}" --job-name "${pid}" --query 'Job.CreatedOn')" || rc=$? ;;
    AWS::AppSync::GraphQLApi)
      cls=no-id; val="$(_revert_identity_aws appsync get-graphql-api --region "${region}" --api-id "${pid}" --query 'graphqlApi.apiId')" || rc=$? ;;
    AWS::Glue::Database)
      cls=unique; val="$(_revert_identity_aws glue get-database --region "${region}" --name "${pid}" --query 'Database.CreateTime')" || rc=$? ;;
    AWS::CodeBuild::Project)
      cls=unique; val="$(_revert_identity_aws codebuild batch-get-projects --region "${region}" --names "${pid}" --query 'projects[0].created')" || rc=$? ;;
    AWS::Events::Connection)
      cls=unique; val="$(_revert_identity_aws events describe-connection --region "${region}" --name "${pid}" --query 'CreationTime')" || rc=$? ;;
    AWS::EFS::FileSystem)
      cls=unique; val="$(_revert_identity_aws efs describe-file-systems --region "${region}" --file-system-id "${pid}" --query 'FileSystems[0].CreationTime')" || rc=$? ;;
    AWS::ServiceDiscovery::PrivateDnsNamespace)
      cls=unique; val="$(_revert_identity_aws servicediscovery get-namespace --region "${region}" --id "${pid}" --query 'Namespace.CreateDate')" || rc=$? ;;
    AWS::ElasticLoadBalancingV2::LoadBalancer)
      cls=unique; val="$(_revert_identity_aws elbv2 describe-load-balancers --region "${region}" --load-balancer-arns "${pid}" --query 'LoadBalancers[0].CreatedTime')" || rc=$? ;;
    AWS::RDS::DBCluster)
      cls=unique; val="$(_revert_identity_aws rds describe-db-clusters --region "${region}" --db-cluster-identifier "${pid}" --query 'DBClusters[0].DbClusterResourceId')" || rc=$? ;;
    AWS::AutoScaling::AutoScalingGroup)
      cls=unique; val="$(_revert_identity_aws autoscaling describe-auto-scaling-groups --region "${region}" --auto-scaling-group-names "${pid}" --query 'AutoScalingGroups[0].CreatedTime')" || rc=$? ;;
    AWS::ImageBuilder::DistributionConfiguration)
      cls=unique; val="$(_revert_identity_aws imagebuilder get-distribution-configuration --region "${region}" --distribution-configuration-arn "${pid}" --query 'distributionConfiguration.dateCreated')" || rc=$? ;;
    AWS::ImageBuilder::ImagePipeline)
      cls=unique; val="$(_revert_identity_aws imagebuilder get-image-pipeline --region "${region}" --image-pipeline-arn "${pid}" --query 'imagePipeline.dateCreated')" || rc=$? ;;
    AWS::ImageBuilder::InfrastructureConfiguration)
      cls=unique; val="$(_revert_identity_aws imagebuilder get-infrastructure-configuration --region "${region}" --infrastructure-configuration-arn "${pid}" --query 'infrastructureConfiguration.dateCreated')" || rc=$? ;;
    AWS::KinesisVideo::Stream)
      case "${pid}" in
        arn:*) val="$(_revert_identity_aws kinesisvideo describe-stream --region "${region}" --stream-arn "${pid}" --query 'StreamInfo.CreationTime')" || rc=$? ;;
        *) val="$(_revert_identity_aws kinesisvideo describe-stream --region "${region}" --stream-name "${pid}" --query 'StreamInfo.CreationTime')" || rc=$? ;;
      esac
      cls=unique ;;
    AWS::KinesisVideo::SignalingChannel)
      case "${pid}" in
        arn:*) val="$(_revert_identity_aws kinesisvideo describe-signaling-channel --region "${region}" --channel-arn "${pid}" --query 'ChannelInfo.CreationTime')" || rc=$? ;;
        *) val="$(_revert_identity_aws kinesisvideo describe-signaling-channel --region "${region}" --channel-name "${pid}" --query 'ChannelInfo.CreationTime')" || rc=$? ;;
      esac
      cls=unique ;;
    AWS::Logs::LogGroup)
      cls=unique; val="$(_revert_identity_aws logs describe-log-groups --region "${region}" --log-group-name-prefix "${pid}" --query "logGroups[?logGroupName=='${pid}'].creationTime | [0]" | grep -vx None | head -n 1)" || rc=$? ;;
    AWS::EMR::InstanceGroupConfig)
      # The AWS CLI has no `list-instance-groups`; DescribeCluster lists the groups.
      cls=gen-id; val="$(_revert_identity_aws emr describe-cluster --region "${region}" --cluster-id "${ctx:?no JobFlowId}" --query "Cluster.InstanceGroups[?Id=='${pid}'].Id | [0]" | grep -vx None)" || rc=$? ;;
    AWS::EMR::InstanceFleetConfig)
      cls=gen-id; val="$(_revert_identity_aws emr list-instance-fleets --region "${region}" --cluster-id "${ctx:?no ClusterId}" --query "InstanceFleets[?Id=='${pid}'].Id | [0]" | grep -vx None)" || rc=$? ;;
    AWS::SNS::Subscription)
      cls=gen-id; val="$(_revert_identity_aws sns get-subscription-attributes --region "${region}" --subscription-arn "${pid}" --query 'Attributes.SubscriptionArn')" || rc=$? ;;
    AWS::Lambda::EventSourceMapping)
      cls=gen-id; val="$(_revert_identity_aws lambda get-event-source-mapping --region "${region}" --uuid "${pid}" --query 'UUID')" || rc=$? ;;
    AWS::EC2::PrefixList)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-managed-prefix-lists --region "${region}" --prefix-list-ids "${pid}" --query 'PrefixLists[0].PrefixListId')" || rc=$? ;;
    AWS::EC2::SecurityGroup)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-security-groups --region "${region}" --group-ids "${pid}" --query 'SecurityGroups[0].GroupId')" || rc=$? ;;
    AWS::EC2::NatGateway)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-nat-gateways --region "${region}" --nat-gateway-ids "${pid}" --query 'NatGateways[0].NatGatewayId')" || rc=$? ;;
    AWS::EC2::Subnet)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-subnets --region "${region}" --subnet-ids "${pid}" --query 'Subnets[0].SubnetId')" || rc=$? ;;
    AWS::EC2::Instance)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-instances --region "${region}" --instance-ids "${pid}" --query 'Reservations[0].Instances[0].InstanceId')" || rc=$? ;;
    AWS::EC2::VPC)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-vpcs --region "${region}" --vpc-ids "${pid}" --query 'Vpcs[0].VpcId')" || rc=$? ;;
    AWS::EC2::VPCEndpoint)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-vpc-endpoints --region "${region}" --vpc-endpoint-ids "${pid}" --query 'VpcEndpoints[0].VpcEndpointId')" || rc=$? ;;
    AWS::Logs::DeliveryDestination)
      cls=no-id; val="$(_revert_identity_aws logs get-delivery-destination --region "${region}" --name "${pid}" --query 'deliveryDestination.arn')" || rc=$? ;;
    AWS::EC2::Volume)
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-volumes --region "${region}" --volume-ids "${pid}" --query 'Volumes[0].VolumeId')" || rc=$? ;;
    AWS::Batch::ComputeEnvironment)
      # A deleted compute environment still lists, as DELETING / DELETED.
      cls=gen-id; val="$(_revert_identity_aws batch describe-compute-environments --region "${region}" --compute-environments "${pid}" --query "computeEnvironments[?status!='DELETING' && status!='DELETED'].computeEnvironmentArn | [0]")" || rc=$? ;;
    AWS::GuardDuty::Detector)
      cls=gen-id; val="$(_revert_identity_aws guardduty get-detector --region "${region}" --detector-id "${pid}" --query 'CreatedAt')" || rc=$? ;;
    AWS::GlobalAccelerator::EndpointGroup)
      # Global Accelerator answers on its us-west-2 endpoint only.
      cls=gen-id; val="$(_revert_identity_aws globalaccelerator describe-endpoint-group --region us-west-2 --endpoint-group-arn "${pid}" --query 'EndpointGroup.EndpointGroupArn')" || rc=$? ;;
    AWS::ElasticLoadBalancingV2::Listener)
      cls=gen-id; val="$(_revert_identity_aws elbv2 describe-listeners --region "${region}" --listener-arns "${pid}" --query 'Listeners[0].ListenerArn')" || rc=$? ;;
    AWS::ElasticLoadBalancingV2::TargetGroup)
      cls=gen-id; val="$(_revert_identity_aws elbv2 describe-target-groups --region "${region}" --target-group-arns "${pid}" --query 'TargetGroups[0].TargetGroupArn')" || rc=$? ;;
    AWS::KMS::Key)
      cls=gen-id; val="$(_revert_identity_aws kms describe-key --region "${region}" --key-id "${pid}" --query 'KeyMetadata.KeyId')" || rc=$? ;;
    AWS::ApiGateway::Resource)
      cls=gen-id; val="$(_revert_identity_aws apigateway get-resource --region "${region}" --rest-api-id "${ctx:?no RestApiId}" --resource-id "${pid}" --query 'id')" || rc=$? ;;
    AWS::ApiGateway::Method)
      cls=no-id; val="$(IFS='|' read -r _a _r _m <<<"${pid}"; _revert_identity_aws apigateway get-method --region "${region}" --rest-api-id "${_a}" --resource-id "${_r}" --http-method "${_m}" --query 'httpMethod')" || rc=$? ;;
    AWS::EC2::SecurityGroupIngress)
      # The composite physicalId survives a re-create; the recorded sgr- rule id does not.
      cls=gen-id; val="$(_revert_identity_aws ec2 describe-security-group-rules --region "${region}" --security-group-rule-ids "${ctx:?no recorded rule Id}" --query 'SecurityGroupRules[0].SecurityGroupRuleId')" || rc=$? ;;
    AWS::EFS::MountTarget)
      cls=gen-id; val="$(_revert_identity_aws efs describe-mount-targets --region "${region}" --mount-target-id "${pid}" --query 'MountTargets[0].MountTargetId')" || rc=$? ;;
    AWS::CloudFront::Distribution)
      cls=gen-id; val="$(_revert_identity_aws cloudfront get-distribution --id "${pid}" --query 'Distribution.Id')" || rc=$? ;;
    AWS::CloudFront::CachePolicy)
      cls=gen-id; val="$(_revert_identity_aws cloudfront get-cache-policy --id "${pid}" --query 'CachePolicy.Id')" || rc=$? ;;
    AWS::CloudFront::OriginRequestPolicy)
      cls=gen-id; val="$(_revert_identity_aws cloudfront get-origin-request-policy --id "${pid}" --query 'OriginRequestPolicy.Id')" || rc=$? ;;
    AWS::CloudWatch::AnomalyDetector)
      # ctx is `<Namespace>|<MetricName>|<Name>=<Value>,...` (single-metric records only).
      cls=no-id; val="$(
        [ -n "${ctx}" ] && [ "${ctx#*|}" != "${ctx}" ] || exit 1
        ns="${ctx%%|*}"; rest="${ctx#*|}"; metric="${rest%%|*}"; dims="${rest#*|}"
        [ "${dims}" = "${rest}" ] && dims=""
        # All recorded dimensions must match, or the detector of another resource on the same metric
        # would count.
        cond=""
        for d in $(printf '%s' "${dims}" | tr ',' ' '); do
          cond="${cond:+${cond} && }SingleMetricAnomalyDetector.Dimensions[?Name=='${d%%=*}' && Value=='${d#*=}']"
        done
        n="$(_revert_identity_aws cloudwatch describe-anomaly-detectors --region "${region}" --namespace "${ns}" --metric-name "${metric}" --query "length(AnomalyDetectors${cond:+[?${cond}]})")" || exit 1
        [ "${n:-0}" -gt 0 ] || exit 1
        printf '%s' "${pid}"
      )" || rc=$? ;;
    AWS::S3Express::DirectoryBucket)
      cls=unique; val="$(_revert_identity_aws s3api list-directory-buckets --region "${region}" --query "Buckets[?Name=='${pid}'].CreationDate | [0]" | grep -vx None | head -n 1)" || rc=$? ;;
    AWS::S3::Bucket)
      # S3 CreationDate can change on bucket edits (e.g. a bucket policy change), so it is no
      # identity.
      cls=no-id; val="$(_revert_identity_aws s3api list-buckets --query "Buckets[?Name=='${pid}'].Name | [0]")" || rc=$? ;;
    AWS::S3::BucketPolicy)
      # Presence only: a revert rewrites the policy document.
      cls=no-id; val="$(_revert_identity_aws s3api get-bucket-policy --bucket "${pid}" --query 'Policy' >/dev/null && printf 'policy-on:%s' "${pid}")" || rc=$? ;;
    AWS::Events::EventBusPolicy)
      cls=no-id; val="$(_revert_identity_aws events describe-event-bus --region "${region}" --name "${pid%%|*}" --query 'Policy' \
        | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const sid=process.argv[1].split("|").pop();const st=(JSON.parse(s).Statement||[]).find(x=>x.Sid===sid);if(st)process.stdout.write(st.Sid);});' "${pid}")" || rc=$? ;;
    AWS::IAM::Policy)
      # One principal still holding the policy passes: a fixture may remove a copy out of band for
      # the revert to restore.
      cls=no-id; val="$(
        held=0
        for principal in $(printf '%s' "${ctx}" | tr ',' ' '); do
          kind="${principal%%:*}"; name="${principal#*:}"
          # No case statement: bash 3.2 misparses its pattern parenthesis in a command
          # substitution.
          [ "${kind}" = role ] || [ "${kind}" = user ] || [ "${kind}" = group ] || exit 1
          if _revert_identity_aws iam "get-${kind}-policy" "--${kind}-name" "${name}" --policy-name "${pid}" \
            --query 'PolicyName' >/dev/null 2>&1; then
            held=$((held + 1))
          fi
        done
        [ "${held}" -gt 0 ] || exit 1
        printf 'policy-on-a-principal:%s' "${pid}"
      )" || rc=$? ;;
    AWS::Route53::RecordSet)
      # Route 53 returns a wildcard as `\052`; normalise that and the trailing dot on both sides.
      cls=no-id; val="$(
        z="${pid%%|*}"; rest="${pid#*|}"; n="${rest%|*}"; t="${rest##*|}"
        got="$(_revert_identity_aws route53 list-resource-record-sets --hosted-zone-id "${z}" \
          --start-record-name "${n}" --start-record-type "${t}" --max-items 1 \
          --query 'ResourceRecordSets[0].[Name, Type]')" || exit 1
        norm() { printf '%s' "$1" | sed -e 's/\\052/*/g' -e 's/\.$//'; }
        [ "$(norm "$(printf '%s' "${got}" | cut -f1)")" = "$(norm "${n}")" ] \
          && [ "$(printf '%s' "${got}" | cut -f2)" = "${t}" ] || exit 1
        printf 'record:%s' "${pid}"
      )" || rc=$? ;;
    AWS::Route53::RecordSetGroup)
      cls=no-id; val="$(_revert_identity_aws route53 get-hosted-zone --id "${pid%%|*}" --query 'HostedZone.Id')" || rc=$? ;;
    AWS::SNS::Topic)
      cls=no-id; val="$(_revert_identity_aws sns get-topic-attributes --region "${region}" --topic-arn "${pid}" --query 'Attributes.TopicArn')" || rc=$? ;;
    AWS::Lambda::Function)
      # LastModified / RevisionId move on every in-place update, so they are no identity.
      cls=no-id; val="$(_revert_identity_aws lambda get-function --region "${region}" --function-name "${pid}" --query 'Configuration.FunctionArn')" || rc=$? ;;
    AWS::Lambda::Permission)
      cls=no-id; val="$(_revert_identity_aws lambda get-policy --region "${region}" --function-name "${ctx:?no FunctionName}" --query 'Policy' \
        | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const sid=process.argv[1].split("|").pop();const st=(JSON.parse(s).Statement||[]).find(x=>x.Sid===sid);if(st)process.stdout.write(st.Sid);});' "${pid}")" || rc=$? ;;
    AWS::ECS::Cluster)
      # A deleted cluster still lists, as INACTIVE.
      cls=no-id; val="$(_revert_identity_aws ecs describe-clusters --region "${region}" --clusters "${pid}" --query "clusters[?status=='ACTIVE'].clusterArn | [0]")" || rc=$? ;;
    AWS::ECS::CapacityProvider)
      cls=no-id; val="$(_revert_identity_aws ecs describe-capacity-providers --region "${region}" --cluster "${ctx:?no ClusterName}" --query "capacityProviders[?name=='${pid##*/}' && status=='ACTIVE'].capacityProviderArn | [0]")" || rc=$? ;;
    AWS::Budgets::Budget)
      cls=no-id; val="$(_revert_identity_aws budgets describe-budget --account-id "$(_revert_identity_aws sts get-caller-identity --query Account)" --budget-name "${pid}" --query 'Budget.BudgetName')" || rc=$? ;;
    AWS::CloudTrail::Trail)
      cls=no-id; val="$(_revert_identity_aws cloudtrail get-trail --region "${region}" --name "${pid}" --query 'Trail.TrailARN')" || rc=$? ;;
    AWS::CloudWatch::Alarm|AWS::CloudWatch::CompositeAlarm)
      # AlarmConfigurationUpdatedTimestamp moves on every in-place update, so it is no identity.
      cls=no-id; val="$(_revert_identity_aws cloudwatch describe-alarms --region "${region}" --alarm-names "${pid}" --alarm-types MetricAlarm CompositeAlarm --query 'MetricAlarms[0].AlarmArn || CompositeAlarms[0].AlarmArn')" || rc=$? ;;
    AWS::SSM::Parameter)
      # Use DescribeParameters, not GetParameter: it never reads the value. Version and
      # LastModifiedDate move on every write.
      cls=no-id; val="$(_revert_identity_aws ssm describe-parameters --region "${region}" --parameter-filters "Key=Name,Values=${pid}" --query 'Parameters[0].Name')" || rc=$? ;;
    AWS::SQS::Queue)
      cls=unique; val="$(_revert_identity_aws sqs get-queue-attributes --region "${region}" --queue-url "${pid}" --attribute-names CreatedTimestamp --query 'Attributes.CreatedTimestamp')" || rc=$? ;;
    AWS::KMS::Alias)
      # --query runs per page: narrow to the alias's key, or a listing of >50 aliases prints one
      # line per page.
      cls=unique; val="$(
        kid="$(_revert_identity_aws kms describe-key --region "${region}" --key-id "${ctx:?no AliasName}" --query 'KeyMetadata.KeyId')" || exit 1
        _revert_identity_aws kms list-aliases --region "${region}" --key-id "${kid}" --query "Aliases[?AliasName=='${ctx}'].CreationDate | [0]" | grep -vx None | head -n 1
      )" || rc=$? ;;
    AWS::SQS::QueuePolicy)
      cls=no-id; val="$(_revert_identity_aws sqs get-queue-attributes --region "${region}" --queue-url "${ctx:?no Queues}" --attribute-names Policy --query 'Attributes.Policy' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{if(s.trim()&&s.trim()!=="None")process.stdout.write("policy-on-queue");});')" || rc=$? ;;
    AWS::SNS::TopicPolicy)
      cls=no-id; val="$(_revert_identity_aws sns get-topic-attributes --region "${region}" --topic-arn "${ctx:?no Topics}" --query 'Attributes.Policy' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{if(s.trim()&&s.trim()!=="None")process.stdout.write("policy-on-topic");});')" || rc=$? ;;
    AWS::SecretsManager::ResourcePolicy)
      cls=no-id; val="$(_revert_identity_aws secretsmanager get-resource-policy --region "${region}" --secret-id "${ctx:?no SecretId}" --query 'ResourcePolicy' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{if(s.trim()&&s.trim()!=="None")process.stdout.write("policy-on-secret");});')" || rc=$? ;;
    AWS::IAM::RolePolicy | AWS::IAM::UserPolicy | AWS::IAM::GroupPolicy)
      cls=no-id; val="$(
        kind="$(printf '%s' "${type#AWS::IAM::}" | sed -e 's/Policy$//' | tr '[:upper:]' '[:lower:]')"
        [ -n "${ctx}" ] || exit 1
        _revert_identity_aws iam "get-${kind}-policy" "--${kind}-name" "${ctx#*|}" --policy-name "${ctx%%|*}" --query 'PolicyName' >/dev/null || exit 1
        printf 'inline-policy:%s' "${ctx}"
      )" || rc=$? ;;
    AWS::IAM::UserToGroupAddition)
      cls=no-id; val="$(
        g="${ctx%%|*}"
        [ -n "${ctx#*|}" ] && [ "${ctx#*|}" != "${ctx}" ] || exit 1
        have="$(_revert_identity_aws iam get-group --group-name "${g}" --query 'Users[].UserName')" || exit 1
        for u in $(printf '%s' "${ctx#*|}" | tr ',' ' '); do
          printf '%s\n' "${have}" | tr '\t' '\n' | grep -qxF -- "${u}" || exit 1
        done
        printf 'members-of:%s' "${ctx}"
      )" || rc=$? ;;
    AWS::Glue::Trigger)
      cls=no-id; val="$(_revert_identity_aws glue get-trigger --region "${region}" --name "${pid}" --query 'Trigger.Name')" || rc=$? ;;
    AWS::SecretsManager::RotationSchedule)
      cls=no-id; val="$(_revert_identity_aws secretsmanager describe-secret --region "${region}" --secret-id "${pid}" --query 'ARN')" || rc=$? ;;
    *)
      return 2 ;;
  esac
  if [ "${rc}" -ne 0 ] || [ -z "${val}" ] || [ "${val}" = "None" ]; then
    echo "FAIL: revert_identity: the ${type} probe of '${pid}' failed or read empty (rc=${rc}, got '${val}')" >&2
    return 1
  fi
  printf '%s:%s' "${cls}" "${val}"
}

revert_identity_snapshot() {
  local out="${1:-}" stack="${2:-}"
  local region="${REVERT_IDENTITY_REGION:-${REGION:-${AWS_REGION:-}}}"
  local cdkd_cmd="" json="" rows="" errfile="" err="" rc=0
  local lid type pid ctx ident prc
  local -a cmd=()
  if [ -z "${out}" ] || [ -z "${stack}" ] || [ "$#" -lt 3 ]; then
    echo "FAIL: revert_identity_snapshot: needs <out-file> <stack> <logicalId>..." >&2
    return 1
  fi
  shift 2
  if [ ! -d "$(dirname "${out}")" ]; then
    echo "FAIL: revert_identity_snapshot: the directory of '${out}' does not exist (did a cleanup remove it after it was created?)" >&2
    return 1
  fi
  if ! : >"${out}" 2>/dev/null; then
    echo "FAIL: revert_identity_snapshot: cannot write '${out}'" >&2
    return 1
  fi
  if [ -z "${region}" ] || [ -z "${STATE_BUCKET:-}" ]; then
    echo "FAIL: revert_identity_snapshot: needs a region (REVERT_IDENTITY_REGION / REGION / AWS_REGION) and STATE_BUCKET" >&2
    return 1
  fi
  cdkd_cmd="$(_revert_identity_cdkd_cmd)" || {
    echo "FAIL: revert_identity_snapshot: no \${CDKD} / \${CLI} / \${LOCAL_DIST} cdkd invocation in scope" >&2
    return 1
  }
  # Word-split on purpose: ${CLI} is `node <path>` in most fixtures.
  # shellcheck disable=SC2206
  cmd=(${cdkd_cmd} state show "${stack}" --state-bucket "${STATE_BUCKET}" --stack-region "${region}" --json)
  errfile="$(mktemp)" || return 1
  json="$("${cmd[@]}" 2>"${errfile}")" || rc=$?
  err="$(cat "${errfile}" 2>/dev/null)"
  rm -f "${errfile}"
  if [ "${rc}" -ne 0 ] || [ -z "${json}" ]; then
    echo "FAIL: revert_identity_snapshot: 'state show ${stack}' failed (rc=${rc})${err:+: ${err}}" >&2
    return 1
  fi
  rows="$(printf '%s' "${json}" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; }).on("end", () => {
  let j;
  try { j = JSON.parse(s); } catch (e) {
    process.stderr.write("FAIL: revert_identity_snapshot: state show output is not JSON\n");
    process.exit(1);
  }
  const resources = (j.state && j.state.resources) || {};
  const out = [];
  for (const lid of process.argv.slice(1)) {
    const r = resources[lid];
    if (!r || !r.resourceType || !r.physicalId) {
      process.stderr.write("FAIL: revert_identity_snapshot: " + lid + " has no state record with a type and physicalId\n");
      process.exit(1);
    }
    if (/[\t\n]/.test(String(r.physicalId))) {
      process.stderr.write("FAIL: revert_identity_snapshot: " + lid + "'"'"'s physicalId holds a tab or newline\n");
      process.exit(1);
    }
    // The one extra value the read of a type needs beside its physical id (the
    // owning API / function, or the rule id a composite id leaves out); "-"
    // when the type needs none, since `read` collapses an empty tab field.
    const props = r.properties || {};
    const attrs = r.attributes || {};
    const ctxOf = {
      "AWS::ApiGateway::Resource": props.RestApiId,
      "AWS::ApiGatewayV2::Stage": props.ApiId,
      "AWS::ECS::CapacityProvider": props.ClusterName,
      "AWS::EMR::InstanceFleetConfig": props.ClusterId,
      "AWS::EMR::InstanceGroupConfig": props.JobFlowId,
      "AWS::CloudWatch::AnomalyDetector": (() => {
        const s = props.SingleMetricAnomalyDetector || props;
        if (!s.Namespace || !s.MetricName) return undefined;
        const dims = (Array.isArray(s.Dimensions) ? s.Dimensions : [])
          .filter((d) => d && typeof d.Name === "string" && typeof d.Value === "string" && !/[,|=\s]/.test(d.Name + d.Value) && !(d.Name + d.Value).includes(String.fromCharCode(39)))
          .map((d) => d.Name + "=" + d.Value);
        return s.Namespace + "|" + s.MetricName + (dims.length ? "|" + dims.join(",") : "");
      })(),
      "AWS::Lambda::Permission": props.FunctionName,
      "AWS::DynamoDB::GlobalTable": Array.isArray(props.Replicas)
        ? props.Replicas.map((x) => x && x.Region).filter((x) => typeof x === "string").sort().join(",")
        : undefined,
      "AWS::EC2::SecurityGroupIngress": attrs.Id,
      "AWS::KMS::Alias": props.AliasName,
      "AWS::SQS::QueuePolicy": Array.isArray(props.Queues) ? props.Queues[0] : undefined,
      "AWS::SNS::TopicPolicy": Array.isArray(props.Topics) ? props.Topics[0] : undefined,
      "AWS::SecretsManager::ResourcePolicy": props.SecretId,
      "AWS::IAM::RolePolicy": props.PolicyName && props.RoleName ? props.PolicyName + "|" + props.RoleName : undefined,
      "AWS::IAM::UserPolicy": props.PolicyName && props.UserName ? props.PolicyName + "|" + props.UserName : undefined,
      "AWS::IAM::GroupPolicy": props.PolicyName && props.GroupName ? props.PolicyName + "|" + props.GroupName : undefined,
      "AWS::IAM::UserToGroupAddition": (() => {
        if (r.resourceType !== "AWS::IAM::UserToGroupAddition" || !props.GroupName || !Array.isArray(props.Users)) return undefined;
        for (const u of props.Users) {
          if (typeof u !== "string" || u === "" || /[,\s|]/.test(u)) {
            process.stderr.write("FAIL: revert_identity_snapshot: " + lid + " lists a user the probe cannot carry (" + JSON.stringify(u) + "): a name with a comma, whitespace or | is unsupported\n");
            process.exit(1);
          }
        }
        return props.GroupName + "|" + props.Users.join(",");
      })(),
      "AWS::IAM::Policy": ["Roles", "Users", "Groups"]
        .flatMap((k) => (Array.isArray(props[k]) ? props[k] : [])
          .filter((x) => typeof x === "string" && x !== "" && !/[,\s]/.test(x))
          .map((x) => k.slice(0, -1).toLowerCase() + ":" + x))
        .join(","),
    };
    const ctx = ctxOf[r.resourceType];
    const ctxText = typeof ctx === "string" && ctx !== "" && !/[\t\n]/.test(ctx) ? ctx : "-";
    out.push(lid + "\t" + r.resourceType + "\t" + r.physicalId + "\t" + ctxText);
  }
  process.stdout.write(out.join("\n") + "\n");
});
' "$@")" || return 1
  # revert_identity_verify reads this header to take the AFTER snapshot; row checks skip it.
  printf '#revert-identity\t%s\t%s\n' "${stack}" "${region}" >"${out}" \
    || { echo "FAIL: revert_identity_snapshot: cannot write '${out}'" >&2; return 1; }
  while IFS="$(printf '\t')" read -r lid type pid ctx; do
    [ -n "${lid}" ] || continue
    prc=0
    ident="$(_revert_identity_probe "${type}" "${pid}" "${region}" "${ctx}")" || prc=$?
    if [ "${prc}" -eq 2 ]; then
      echo "FAIL: revert_identity_snapshot: no AWS identity probe for ${type} (${lid}); add one to tests/integration/revert-identity.sh" >&2
      printf '%s\t%s\t%s\t%s\n' "${lid}" "${type}" "${pid}" "NO-PROBE" >>"${out}"
      return 1
    fi
    [ "${prc}" -eq 0 ] || return 1
    printf '%s\t%s\t%s\t%s\n' "${lid}" "${type}" "${pid}" "${ident}" >>"${out}" || return 1
    echo "    revert-identity: ${lid} (${type}) ${pid} -> ${ident}"
  done <<EOF
${rows}
EOF
}

# Identity is judged first, so a replacement is never hidden behind an output-wording failure.
revert_identity_verify() {
  local before="${1:-}" after="${2:-}" want="${3:-}" log="${4:-}" stack region lid _rest
  local -a lids=()
  if [ "$#" -lt 4 ] || [ -z "${before}" ] || [ -z "${after}" ]; then
    echo "FAIL: revert_identity_verify: needs <before-file> <after-file> <expected-count> <log-file> [options]" >&2
    return 1
  fi
  shift 4
  if [ ! -s "${before}" ]; then
    echo "FAIL: revert_identity_verify: no BEFORE snapshot at '${before}' (take one with revert_identity_snapshot before the revert)" >&2
    return 1
  fi
  stack="$(awk -F '\t' 'NR == 1 && $1 == "#revert-identity" {print $2}' "${before}")"
  region="$(awk -F '\t' 'NR == 1 && $1 == "#revert-identity" {print $3}' "${before}")"
  while IFS="$(printf '\t')" read -r lid _rest; do
    case "${lid}" in '' | '#'*) continue ;; esac
    lids+=("${lid}")
  done <"${before}"
  if [ -z "${stack}" ] || [ -z "${region}" ] || [ "${#lids[@]}" -eq 0 ]; then
    echo "FAIL: revert_identity_verify: the BEFORE snapshot '${before}' names no stack, region or logical id" >&2
    return 1
  fi
  REVERT_IDENTITY_REGION="${region}" revert_identity_snapshot "${after}" "${stack}" "${lids[@]}" || return 1
  revert_identity_assert_unchanged "${before}" "${after}" "${want}" || return 1
  revert_output_assert_no_replacement "${log}" "$@" || return 1
}

revert_identity_assert_unchanged() {
  local before="${1:-}" after="${2:-}" want="${3:-}" f n bad
  case "${want}" in
    '' | *[!0-9]* | 0)
      echo "FAIL: revert_identity_assert_unchanged: <expected-count> must be a positive integer, got '${want}'" >&2
      return 1 ;;
  esac
  for f in "${before}" "${after}"; do
    if [ -z "${f}" ] || [ ! -f "${f}" ]; then
      echo "FAIL: revert_identity_assert_unchanged: snapshot file '${f}' is missing" >&2
      return 1
    fi
    n="$(grep -c -v -e '^#' -e '^$' "${f}")" || n=0
    if [ "${n}" -ne "${want}" ]; then
      echo "FAIL: revert_identity_assert_unchanged: ${f} holds ${n} row(s), want ${want}" >&2
      return 1
    fi
    bad="$(awk -F '\t' '/^#/ {next} NF != 4 || $1 == "" || $2 == "" || $3 == "" || $4 == "" || $4 == "NO-PROBE" || $4 ~ /:$/' "${f}")"
    if [ -n "${bad}" ]; then
      echo "FAIL: revert_identity_assert_unchanged: ${f} has an empty or unprobed row:" >&2
      printf '%s\n' "${bad}" >&2
      return 1
    fi
  done
  if ! cmp -s "${before}" "${after}"; then
    echo "FAIL: the drift revert REPLACED or re-created a resource (its identity changed; go-to-k/cdkd#6639):" >&2
    diff "${before}" "${after}" >&2 || true
    return 1
  fi
  echo "    OK: drift --revert kept the identity of all ${want} resource(s) it touched"
}

# Must match cdkd's refusal and remedy wording in src/; allowed only with expect-refusal.
_REVERT_IDENTITY_REFUSAL_RE='never replaces|cannot be (reverted|updated) in place|cannot recreate one|cdkd sent the policy to no principal'
# Allowed in both modes: the IAM providers' line saying the live name was kept. Must match their
# wording.
_REVERT_IDENTITY_KEEPS_NAME_RE='is not reverted — the (role|policy) .* keeps its name'

revert_output_assert_no_replacement() {
  local log="${1:-}" mode="" arg lit plain hits backstop refusals
  local -a ignores=()
  if [ -z "${log}" ] || [ ! -s "${log}" ]; then
    echo "FAIL: revert_output_assert_no_replacement: revert log '${log}' is missing or empty" >&2
    return 1
  fi
  shift
  for arg in "$@"; do
    case "${arg}" in
      expect-refusal) mode=expect-refusal ;;
      ignore=?*) ignores+=("${arg#ignore=}") ;;
      *) echo "FAIL: revert_output_assert_no_replacement: unknown option '${arg}'" >&2; return 1 ;;
    esac
  done
  plain="$(sed $'s/\x1b\\[[0-9;]*m//g' "${log}")" || return 1
  # The state bucket name is chosen per run and echoed in summary lines, so it is always ignored.
  [ -n "${STATE_BUCKET:-}" ] && ignores+=("${STATE_BUCKET}")
  if [ "${#ignores[@]}" -gt 0 ]; then
    for lit in "${ignores[@]}"; do
      plain="$(REVERT_IDENTITY_LIT="${lit}" perl -pe 's/\Q$ENV{REVERT_IDENTITY_LIT}\E/<ignored>/g' <<<"${plain}")" || return 1
    done
  fi
  backstop="$(grep -E 'the provider REPLACED the resource' <<<"${plain}" || true)"
  if [ -n "${backstop}" ]; then
    echo "FAIL: cdkd's revert backstop reports a provider REPLACED a resource (go-to-k/cdkd#6638):" >&2
    printf '%s\n' "${backstop}" >&2
    return 1
  fi
  hits="$(grep -iE 'replac|re-?creat' <<<"${plain}" | grep -vE '\[WARNING\] aws-cdk-lib|aws-cdk-lib\.' \
    | grep -vE "${_REVERT_IDENTITY_KEEPS_NAME_RE}" || true)"
  if [ "${mode}" = "expect-refusal" ]; then
    refusals="$(grep -E "${_REVERT_IDENTITY_REFUSAL_RE}" <<<"${hits}" || true)"
    if [ -z "${refusals}" ]; then
      echo "FAIL: revert_output_assert_no_replacement: the revert was expected to be refused, but its output carries none of cdkd's refusal wording (${_REVERT_IDENTITY_REFUSAL_RE}); the wording may have drifted" >&2
      return 1
    fi
    hits="$(grep -vE "${_REVERT_IDENTITY_REFUSAL_RE}" <<<"${hits}" || true)"
  fi
  if [ -n "${hits}" ]; then
    echo "FAIL: the drift revert output reports a replacement or re-create (go-to-k/cdkd#6639):" >&2
    printf '%s\n' "${hits}" >&2
    return 1
  fi
  echo "    OK: the drift revert output reports no replacement"
}
