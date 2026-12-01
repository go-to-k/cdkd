import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import type { Construct } from 'constructs';

export const TEMPLATE_PREFIX = 'cdkd-integ-drift-json-string';

/**
 * One Cloud Control-routed `AWS::ECR::RepositoryCreationTemplate` whose
 * `LifecyclePolicy` is a JSON document carried as a string (go-to-k/cdkd#7496).
 * The template creates no repository: it only applies to repositories a
 * pull-through cache rule would create under its prefix, and none exists.
 */
export class DriftJsonStringContentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new ecr.CfnRepositoryCreationTemplate(this, 'Tmpl', {
      prefix: TEMPLATE_PREFIX,
      appliedFor: ['PULL_THROUGH_CACHE'],
      description: 'cdkd integ drift-json-string-content',
      imageTagMutability: 'IMMUTABLE',
      encryptionConfiguration: { encryptionType: 'AES256' },
      lifecyclePolicy: JSON.stringify({
        rules: [
          {
            rulePriority: 1,
            selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: 5 },
            action: { type: 'expire' },
          },
        ],
      }),
    });
  }
}
