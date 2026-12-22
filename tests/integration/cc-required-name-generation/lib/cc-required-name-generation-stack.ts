import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * Raw `CfnResource`: the L1 `CfnRepository` props type requires `repositoryName`.
 * covers: AWS::CodeCommit::Repository
 */
export class CcRequiredNameGenerationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new cdk.CfnResource(this, 'Repo', {
      type: 'AWS::CodeCommit::Repository',
      properties: { RepositoryDescription: 'cdkd #5095 Cloud Control generated name' },
    });
  }
}
