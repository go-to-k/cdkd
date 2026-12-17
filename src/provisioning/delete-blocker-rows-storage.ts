import {
  none,
  handled,
  refused,
  perms,
  P,
  T,
  type DeleteBlockerRow,
} from './delete-blocker-inventory-shape.js';

/** The inventory's IAM, secrets and data-store rows. */

const IAM_STARTED = `${T}iam-delete-started-4946.test.ts`;
const USER_STRIP = '%s, then DeleteUser refused: unconfirmed';
const GROUP_STRIP = '%s, then DeleteGroup refused: unconfirmed';

export const STORAGE_ROWS: readonly DeleteBlockerRow[] = [
  // --- IAM ---
  {
    type: 'AWS::IAM::Role',
    source: perms(
      'iam:DetachRolePolicy, iam:DeleteRolePolicy (no iam:RemoveRoleFromInstanceProfile)'
    ),
    blockers: [
      handled(
        'attached managed policies',
        `${P}iam-role/delete.ts`,
        'DetachRolePolicyCommand',
        `${T}iam-role-provider.test.ts`,
        'should detach managed policies before deleting role'
      ),
      handled(
        'inline policies',
        `${P}iam-role/delete.ts`,
        'DeleteRolePolicyCommand',
        `${T}iam-role-provider.test.ts`,
        'should delete inline policies before deleting role'
      ),
      // The handler cannot remove it either: CloudFormation fails with DeleteConflict.
      refused(
        // go-to-k/cdkd#6770 / #6808: on every delete, a same-name
        // re-create's delete-first and a rollback's included; the wording
        // names the run.
        'an instance profile outside the stack still holding the role (destroy, removal, replacement, re-create)',
        `${P}iam-role/delete.ts`,
        'did not delete (a profile created outside the stack, or'
      ),
    ],
    beyondCfn: [
      "on a same-name re-create's or a rollback's delete only, removes the role from the stack's own instance profiles, those its records name, where DeleteRole would refuse with DeleteConflict (#6770, #6808)",
    ],
  },
  {
    type: 'AWS::IAM::ManagedPolicy',
    source: perms(
      'iam:ListEntitiesForPolicy, iam:DetachRolePolicy, iam:DetachGroupPolicy, iam:DetachUserPolicy, iam:ListPolicyVersions, iam:DeletePolicyVersion (#7117 probe: the handler detaches only the declared Roles / Groups / Users; with a role attached outside the stack the delete failed with "Cannot delete a policy attached to entities")'
    ),
    blockers: [
      handled(
        'attachments to the roles, groups and users the policy declares',
        `${P}iam-managed-policy-provider.ts`,
        'DetachRolePolicyCommand',
        `${T}iam-managed-policy-undeclared-principals-7117.test.ts`,
        'matches declared names ignoring case, as IAM does, and deletes'
      ),
      refused(
        'a role, group or user attached outside the policy (destroy, removal, replacement cleanup)',
        `${P}iam-managed-policy/delete.ts`,
        'which the policy does not list in its Roles / Users / Groups'
      ),
      handled(
        'non-default policy versions',
        `${P}iam-managed-policy-provider.ts`,
        'DeletePolicyVersionCommand',
        `${T}iam-managed-policy-provider.test.ts`,
        'detaches every principal AWS-side and deletes non-default versions before DeletePolicy'
      ),
    ],
  },
  {
    type: 'AWS::IAM::InstanceProfile',
    source: perms('iam:GetInstanceProfile, iam:RemoveRoleFromInstanceProfile'),
    blockers: [
      handled(
        'its roles',
        `${P}iam-instance-profile-provider.ts`,
        'RemoveRoleFromInstanceProfileCommand',
        IAM_STARTED,
        'a role removed, then DeleteInstanceProfile refused: unconfirmed'
      ),
    ],
  },
  {
    type: 'AWS::IAM::User',
    source: perms(
      'iam:RemoveUserFromGroup, iam:DetachUserPolicy, iam:DeleteUserPolicy, iam:DeleteLoginProfile, iam:DeleteAccessKey'
    ),
    blockers: [
      handled(
        'group memberships',
        `${P}iam-user-group/user-delete.ts`,
        'RemoveUserFromGroupCommand',
        IAM_STARTED,
        USER_STRIP,
        'removed from a group'
      ),
      handled(
        'attached managed policies',
        `${P}iam-user-group/user-delete.ts`,
        'DetachUserPolicyCommand',
        IAM_STARTED,
        USER_STRIP,
        'a managed policy detached'
      ),
      handled(
        'inline policies',
        `${P}iam-user-group/user-delete.ts`,
        'DeleteUserPolicyCommand',
        IAM_STARTED,
        USER_STRIP,
        'an inline policy deleted'
      ),
      handled(
        'the login profile',
        `${P}iam-user-group/user-delete.ts`,
        'DeleteLoginProfileCommand',
        IAM_STARTED,
        USER_STRIP,
        'the login profile deleted'
      ),
      handled(
        'access keys',
        `${P}iam-user-group/user-delete.ts`,
        'DeleteAccessKeyCommand',
        IAM_STARTED,
        USER_STRIP,
        'an access key deleted'
      ),
    ],
    beyondCfn: [
      'deletes the permissions boundary, which DeleteUser does not need removed',
      'removes group memberships, managed-policy attachments, inline policies and a login profile made outside the stack, which the handler refuses over (#7117 probe: only an out-of-band access key was deleted); each ends with the user, so no other principal loses anything',
    ],
  },
  {
    type: 'AWS::IAM::Group',
    source: perms('iam:DetachGroupPolicy, iam:DeleteGroupPolicy (no iam:RemoveUserFromGroup)'),
    blockers: [
      handled(
        'attached managed policies',
        `${P}iam-user-group/group.ts`,
        'DetachGroupPolicyCommand',
        IAM_STARTED,
        GROUP_STRIP,
        'a managed policy detached'
      ),
      handled(
        'inline policies',
        `${P}iam-user-group/group.ts`,
        'DeleteGroupPolicyCommand',
        IAM_STARTED,
        GROUP_STRIP,
        'an inline policy deleted'
      ),
      // The handler cannot remove it either: CloudFormation fails with DeleteConflict.
      refused(
        // go-to-k/cdkd#6770 / #6808: as the role's.
        'a user outside the stack still in the group (destroy, removal, replacement, re-create)',
        `${P}iam-user-group/group.ts`,
        'did not remove (a user added outside the stack, one '
      ),
    ],
    beyondCfn: [
      "on a same-name re-create's or a rollback's delete only, removes the stack's own member users, those its records name, where DeleteGroup would refuse a group with users (#6750, #6808)",
    ],
  },
  none(
    'AWS::IAM::Policy',
    'DeleteRolePolicyCommand',
    perms('iam:DeleteRolePolicy, iam:DeleteUserPolicy, iam:DeleteGroupPolicy (the delete itself)')
  ),
  none(
    'AWS::IAM::AccessKey',
    'DeleteAccessKeyCommand',
    'https://docs.aws.amazon.com/IAM/latest/APIReference/API_DeleteAccessKey.html (no registry delete handler; DeleteAccessKey has no precondition)'
  ),
  none(
    'AWS::IAM::UserToGroupAddition',
    'RemoveUserFromGroupCommand',
    'https://docs.aws.amazon.com/IAM/latest/APIReference/API_RemoveUserFromGroup.html (no registry delete handler; the delete is RemoveUserFromGroup)'
  ),

  // --- Secrets, data stores ---
  none(
    'AWS::SecretsManager::ResourcePolicy',
    'DeleteResourcePolicyCommand',
    perms('secretsmanager:DeleteResourcePolicy, secretsmanager:GetResourcePolicy')
  ),
  none(
    'AWS::SecretsManager::RotationSchedule',
    'CancelRotateSecretCommand',
    perms('secretsmanager:CancelRotateSecret, secretsmanager:DescribeSecret')
  ),
  none(
    'AWS::SecretsManager::SecretTargetAttachment',
    'PutSecretValueCommand',
    perms('secretsmanager:GetSecretValue, secretsmanager:PutSecretValue')
  ),
  {
    type: 'AWS::SecretsManager::Secret',
    source: perms('secretsmanager:DescribeSecret, secretsmanager:RemoveRegionsFromReplication'),
    blockers: [
      handled(
        'replica regions',
        `${P}secretsmanager-secret/delete.ts`,
        'RemoveRegionsFromReplicationCommand',
        `${T}secretsmanager-secret-provider-delete-replicas-5323.test.ts`,
        'removes every replica region, then deletes the primary'
      ),
    ],
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    source: perms(
      'dynamodb:Describe*, dynamodb:DeleteTable, application-autoscaling:DeleteScalingPolicy, application-autoscaling:DeleteScheduledAction, application-autoscaling:DeregisterScalableTarget'
    ),
    blockers: [
      handled(
        'replicas in other regions',
        `${P}dynamodb-globaltable/delete.ts`,
        'dropReplicaForDelete',
        `${T}dynamodb-globaltable-provider-roundtrip.test.ts`,
        'drops non-local replicas via UpdateTable Delete before DeleteTable'
      ),
      // go-to-k/cdkd#8541: CloudTrail showed the stack delete's ONE call; the
      // Cloud Control route hands such a table to this provider.
      handled(
        'every replica and witness of a MultiRegionConsistency STRONG table, in one UpdateTable',
        `${P}dynamodb-globaltable/delete-replicas.ts`,
        'GlobalTableWitnessUpdates',
        `${T}dynamodb-globaltable-mrsc-delete-8541.test.ts`,
        'is waited for before DeleteTable, which refuses while it is listed'
      ),
      handled(
        'application autoscaling targets and policies',
        `${P}dynamodb-globaltable/autoscaling.ts`,
        'DeregisterScalableTargetCommand',
        `${T}dynamodb-globaltable-provider-roundtrip.test.ts`,
        'tears down autoscaling targets BEFORE DeleteTable (regression PR #403 blocker — orphan leak)'
      ),
    ],
  },
  none(
    'AWS::DynamoDB::Table',
    'DeleteTableCommand',
    perms('dynamodb:DeleteTable, dynamodb:DescribeTable')
  ),
  none(
    'AWS::Kinesis::Stream',
    'DeleteStreamCommand',
    'https://docs.aws.amazon.com/kinesis/latest/APIReference/API_DeleteStream.html (#6751 probe: with a consumer registered out of band, the stack delete failed with "DeleteStream can\'t delete ... because there are consumers associated with this data stream", so the handler does not set EnforceConsumerDeletion)',
    [
      'deletes every registered consumer (EnforceConsumerDeletion), which the handler refuses over; a consumer cannot outlive its stream',
    ]
  ),
  none(
    'AWS::Kinesis::StreamConsumer',
    'DeregisterStreamConsumerCommand',
    perms('kinesis:DeregisterStreamConsumer (the delete itself)')
  ),
  {
    type: 'AWS::RDS::DBCluster',
    source:
      'https://github.com/aws-cloudformation/aws-cloudformation-resource-providers-rds/blob/5a410e843efb90076c1c4d322707bc989e5a058b/aws-rds-dbcluster/src/main/java/software/amazon/rds/dbcluster/DeleteHandler.java#L47-L61 (RemoveFromGlobalCluster when GlobalClusterIdentifier is set; no member-instance delete. The current registry schema also lists rds:DeleteDBInstance, yet in the #6751 probe the stack delete of a cluster with an out-of-band member failed with "Cluster can\'t be deleted. It still contains DB instances in a non-deleting state")',
    blockers: [
      handled(
        'global cluster membership',
        `${P}rds/cluster-delete.ts`,
        'RemoveFromGlobalClusterCommand',
        `${T}rds-provider-global-member-delete-4029.test.ts`,
        'detaches by ARN, waits until it left the member list, then deletes without a snapshot'
      ),
    ],
    beyondCfn: [
      'deletes the express-configuration writer instance it recorded, which the express API requires gone first (#5984)',
    ],
  },
  none(
    'AWS::RDS::DBInstance',
    'DeleteDBInstanceCommand',
    'https://github.com/aws-cloudformation/aws-cloudformation-resource-providers-rds/blob/5a410e843efb90076c1c4d322707bc989e5a058b/aws-rds-dbinstance/src/main/java/software/amazon/rds/dbinstance/DeleteHandler.java#L61-L62 (a single DeleteDBInstance)'
  ),
  none(
    'AWS::RDS::DBSubnetGroup',
    'DeleteDBSubnetGroupCommand',
    perms('rds:DeleteDBSubnetGroup, rds:DescribeDBSubnetGroups')
  ),
  none(
    'AWS::RDS::DBParameterGroup',
    'DeleteDBParameterGroupCommand',
    perms('rds:DeleteDBParameterGroup')
  ),
  none(
    'AWS::RDS::DBClusterParameterGroup',
    'DeleteDBClusterParameterGroupCommand',
    perms('rds:DeleteDBClusterParameterGroup')
  ),
  none(
    'AWS::RDS::DBProxy',
    'DeleteDBProxyCommand',
    perms('rds:DescribeDBProxies, rds:DeleteDBProxy')
  ),
  none(
    'AWS::RDS::DBProxyEndpoint',
    'DeleteDBProxyEndpointCommand',
    perms('rds:DescribeDBProxyEndpoints, rds:DeleteDBProxyEndpoint')
  ),
  none(
    'AWS::RDS::DBProxyTargetGroup',
    'DeregisterDBProxyTargetsCommand',
    perms('rds:DeregisterDBProxyTargets (the delete itself)')
  ),
  none(
    'AWS::DocDB::DBCluster',
    'DeleteDBClusterCommand',
    'https://docs.aws.amazon.com/documentdb/latest/developerguide/API_DeleteDBCluster.html (no registry delete permissions. #6751 probe, from CloudTrail: with an out-of-band member instance the handler sent only DescribeDBClusters and DeleteDBCluster, and the stack delete failed with "Cluster can\'t be deleted. It still contains DB instances". For a global-cluster member it sent DeleteDBCluster with no RemoveFromGlobalCluster)',
    [
      'detaches a cluster recording a GlobalClusterIdentifier from its global cluster before DeleteDBCluster, which the handler does not',
    ]
  ),
  none('AWS::DocDB::DBSubnetGroup', 'DeleteDBSubnetGroupCommand', perms('rds:DeleteDBSubnetGroup')),
  none(
    'AWS::DocDB::DBInstance',
    'DeleteDBInstanceCommand',
    perms('rds:DeleteDBInstance, rds:DescribeDBInstances')
  ),
  none(
    'AWS::Neptune::DBSubnetGroup',
    'DeleteDBSubnetGroupCommand',
    perms('rds:DeleteDBSubnetGroup, rds:DescribeDBSubnetGroups')
  ),
  none(
    'AWS::Neptune::DBCluster',
    'DeleteDBClusterCommand',
    perms(
      'rds:DeleteDBCluster, rds:DeleteDBInstance, rds:RemoveFromGlobalCluster (#6751 probe: with an out-of-band member instance the stack delete failed with "Cluster can\'t be deleted. It still contains DB instances", so the handler deletes no member. CloudTrail shows it detaching a global-cluster member first; a declared GlobalClusterIdentifier routes the type to Cloud Control, which keeps that delete)'
    )
  ),
  none(
    'AWS::Neptune::DBInstance',
    'DeleteDBInstanceCommand',
    perms('rds:DeleteDBInstance, rds:DescribeDBInstances, rds:CreateDBSnapshot')
  ),
  none(
    'AWS::ElastiCache::SubnetGroup',
    'DeleteCacheSubnetGroupCommand',
    perms('elasticache:DeleteCacheSubnetGroup')
  ),
  none(
    'AWS::ElastiCache::CacheCluster',
    'DeleteCacheClusterCommand',
    perms(
      'elasticache:DeleteCacheCluster, elasticache:CreateSnapshot (a final snapshot, not a blocker)'
    )
  ),
  {
    type: 'AWS::EFS::FileSystem',
    source: perms(
      'elasticfilesystem:DeleteReplicationConfiguration, elasticfilesystem:DescribeReplicationConfigurations (#6751 probe, with the replication configuration added out of band, since a declared ReplicationConfiguration routes the type to Cloud Control: DeleteFileSystem refuses a replication source with FileSystemInUse; the handler deleted the configuration, polled until ReplicationNotFound, then deleted the file system, leaving the destination standing. A destination-only file system was not probed)'
    ),
    blockers: [
      // Only the configuration it is the SOURCE of; a destination's refusal stands.
      handled(
        'the replication configuration it is the source of',
        `${P}efs/file-system.ts`,
        'DeleteReplicationConfigurationCommand',
        `${T}efs-delete-replication-6751.test.ts`,
        'deletes its own replication configuration after a FileSystemInUse refusal, waits for the teardown, then deletes'
      ),
    ],
  },
  none(
    'AWS::FSx::FileSystem',
    'DeleteFileSystemCommand',
    'https://docs.aws.amazon.com/fsx/latest/APIReference/API_DeleteFileSystem.html (no registry delete handler. #6751 probe: for a PERSISTENT_2 Lustre file system with a data repository association added out of band, CloudTrail shows the handler sending only DeleteFileSystem with no per-type configuration, and the delete succeeded. ONTAP, Windows and OpenZFS were not probed)'
  ),
  none(
    'AWS::EFS::MountTarget',
    'DeleteMountTargetCommand',
    perms('elasticfilesystem:DeleteMountTarget')
  ),
  none(
    'AWS::EFS::AccessPoint',
    'DeleteAccessPointCommand',
    perms('elasticfilesystem:DeleteAccessPoint')
  ),
  {
    type: 'AWS::ECR::Repository',
    source:
      'https://github.com/aws-cloudformation/aws-cloudformation-resource-providers-ecr/blob/6f18348c737eedc3770fd5a17ac1f7d0b58aef54/aws-ecr-repository/src/main/java/software/amazon/ecr/repository/Translator.java#L100-L106 (DeleteRepository force = EmptyOnDelete)',
    blockers: [
      handled(
        'its images, when EmptyOnDelete is true',
        `${P}ecr-provider.ts`,
        'EmptyOnDelete',
        `${T}providers/ecr-provider-delete-data-guard.test.ts`,
        'force-deletes when EmptyOnDelete: true is in the properties'
      ),
    ],
  },
  none(
    'AWS::S3::Bucket',
    'DeleteBucketCommand',
    perms('s3:DeleteBucket, s3:ListBucket (a non-empty bucket is refused)')
  ),
  none(
    'AWS::S3::BucketPolicy',
    'DeleteBucketPolicyCommand',
    perms('s3:GetBucketPolicy, s3:DeleteBucketPolicy')
  ),
  none('AWS::S3Express::DirectoryBucket', 'DeleteBucketCommand', perms('s3express:DeleteBucket')),
  none(
    'AWS::S3Tables::TableBucket',
    'DeleteTableBucketCommand',
    perms(
      's3tables:DeleteTableBucket (a bucket holding tables or namespaces is refused, as cdkd refuses one since #6766, emptying it only under --force-stateful-recreation)'
    )
  ),
  none('AWS::S3Tables::Namespace', 'DeleteNamespaceCommand', perms('s3tables:DeleteNamespace')),
  none(
    'AWS::S3Tables::Table',
    'DeleteTableCommand',
    perms('s3tables:GetTable, s3tables:DeleteTable')
  ),
  none(
    'AWS::S3Vectors::VectorBucket',
    'DeleteVectorBucketCommand',
    perms(
      's3vectors:GetVectorBucket, s3vectors:DeleteVectorBucket (a bucket holding vector indexes is refused, as cdkd refuses one since #6766, emptying it only under --force-stateful-recreation)'
    )
  ),
  none('AWS::SQS::Queue', 'DeleteQueueCommand', perms('sqs:DeleteQueue, sqs:GetQueueAttributes')),
  none(
    'AWS::SQS::QueuePolicy',
    'SetQueueAttributesCommand',
    perms('sqs:SetQueueAttributes (the delete itself)')
  ),
  none('AWS::SNS::Topic', 'DeleteTopicCommand', perms('sns:GetTopicAttributes, sns:DeleteTopic'), [
    'the subscriptions (ListSubscriptionsByTopic, Unsubscribe; sns-topic/unsubscribe-before-delete.ts): DeleteTopic leaves them listed and delivering for minutes, to a topic re-created under the name too (measured, go-to-k/cdkd#8229)',
  ]),
  none(
    'AWS::SNS::Subscription',
    'UnsubscribeCommand',
    perms('sns:Unsubscribe (the delete itself)')
  ),
  none(
    'AWS::SNS::TopicPolicy',
    'SetTopicAttributesCommand',
    perms('sns:SetTopicAttributes (the delete itself)')
  ),
  none('AWS::SSM::Parameter', 'DeleteParameterCommand', perms('ssm:DeleteParameter')),
  none('AWS::SSM::Document', 'DeleteDocumentCommand', perms('ssm:DeleteDocument')),
  none(
    'AWS::KMS::Key',
    'ScheduleKeyDeletionCommand',
    'https://github.com/aws-cloudformation/aws-cloudformation-resource-providers-kms/blob/master/key/src/main/java/software/amazon/kms/key/DeleteHandler.java#L38 (ScheduleKeyDeletion only)'
  ),
  none('AWS::KMS::Alias', 'DeleteAliasCommand', perms('kms:DeleteAlias')),
  none(
    'AWS::KinesisFirehose::DeliveryStream',
    'DeleteDeliveryStreamCommand',
    perms(
      'firehose:DeleteDeliveryStream, kms:RevokeGrant (a grant, not a precondition of the delete)'
    )
  ),
];
