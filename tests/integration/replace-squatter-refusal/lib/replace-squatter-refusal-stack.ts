import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';

/** covers: AWS::ECR::Repository */
export class ReplaceSquatterRefusalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'replace-squatter-refusal');

    const name = process.env.REPO_NAME;
    const repo = new ecr.CfnRepository(this, 'Repo', {
      ...(name !== undefined && name !== '' && { repositoryName: name }),
      ...(process.env.REPO_KMS === 'true' && {
        encryptionConfiguration: { encryptionType: 'KMS' },
      }),
      emptyOnDelete: true,
    });
    repo.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
