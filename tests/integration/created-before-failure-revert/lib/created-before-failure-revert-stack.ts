import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** covers: AWS::ECR::Repository */
export class CreatedBeforeFailureEcrStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    addOrphanRepo(this, `${id.toLowerCase()}-orphan-repo`);
  }
}

/**
 * The invalid tagStatus is intentional: ECR rejects the policy only after CreateRepository has
 * succeeded.
 */
function addOrphanRepo(scope: Construct, repositoryName: string): void {
  const repo = new ecr.CfnRepository(scope, 'OrphanRepo', {
    repositoryName,
    lifecyclePolicy: {
      lifecyclePolicyText: JSON.stringify({
        rules: [
          {
            rulePriority: 1,
            selection: {
              tagStatus: 'cdkd-not-a-tag-status',
              countType: 'imageCountMoreThan',
              countNumber: 1,
            },
            action: { type: 'expire' },
          },
        ],
      }),
    },
  });
  repo.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
}

class OrphanRepoChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, repositoryName: string) {
    super(scope, id);
    // Pin the logical id so the child state key is `<Parent>~Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    new ssm.CfnParameter(this, 'ChildAnchor', { type: 'String', value: 'cdkd-4738' });
    if (process.env.NESTED_ORPHAN === '1') addOrphanRepo(this, repositoryName);
  }
}

/** covers: AWS::CloudFormation::Stack */
export class CreatedBeforeFailureNestedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new OrphanRepoChild(this, 'Child', `${id.toLowerCase()}-orphan-repo`);
  }
}

/**
 * The policy is deliberately invalid: SNS rejects it after CreateTopic, inside the try whose catch
 * deletes the topic.
 * covers: AWS::SNS::Topic
 */
export class CreatedBeforeFailureSnsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const topic = new sns.CfnTopic(this, 'Topic', {
      topicName: `${id}-topic`,
      dataProtectionPolicy: { Name: 'cdkd-invalid' },
    });
    topic.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}

/**
 * The `.test` domain is deliberate; no DomainValidationOptions, so nothing writes a DNS record.
 * covers: AWS::CertificateManager::Certificate
 */
export class CreatedBeforeFailureDeadlineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cert = new acm.CfnCertificate(this, 'DeadlineCert', {
      domainName: 'cdkd-cbfr-deadline.example.test',
      validationMethod: 'DNS',
    });
    cert.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
