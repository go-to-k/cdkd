import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import type { Construct } from 'constructs';

/**
 * A deployment that declares `StageName` makes the stage. Cloud Control refuses every update of it, so
 * the stage's settings change through API Gateway.
 *
 * covers: AWS::ApiGateway::Deployment
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGateway::Resource
 * covers: AWS::ApiGateway::RestApi
 */
export class ApigwDeploymentStageUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'before';
    const name = `cdkd-stage-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;

    const api = new apigateway.CfnRestApi(this, 'Api', { name });
    api.overrideLogicalId('Api');
    const deployment = new apigateway.CfnDeployment(this, 'Deployment', {
      restApiId: api.ref,
      description: phase === 'described' ? 'second' : 'first',
      stageName: phase === 'renamed' ? 'other' : 'live',
    });
    deployment.overrideLogicalId('Deployment');
    for (const httpMethod of ['GET', 'POST']) {
      deployment.addDependency(
        new apigateway.CfnMethod(this, `Root${httpMethod}`, {
          restApiId: api.ref,
          resourceId: api.attrRootResourceId,
          httpMethod,
          authorizationType: 'NONE',
          integration: { type: 'MOCK' },
        })
      );
    }

    const pets = new apigateway.CfnResource(this, 'Pets', {
      restApiId: api.ref,
      parentId: api.attrRootResourceId,
      pathPart: 'pets',
    });
    const pet = new apigateway.CfnResource(this, 'Pet', {
      restApiId: api.ref,
      parentId: pets.ref,
      pathPart: '{id}',
    });
    deployment.addDependency(
      new apigateway.CfnMethod(this, 'PetGET', {
        restApiId: api.ref,
        resourceId: pet.ref,
        httpMethod: 'GET',
        authorizationType: 'NONE',
        integration: { type: 'MOCK' },
      })
    );

    const throttle = (httpMethod: string, throttlingRateLimit: number, resourcePath = '/') => ({
      httpMethod,
      resourcePath,
      throttlingRateLimit,
    });
    const before: apigateway.CfnDeployment.StageDescriptionProperty = {
      description: 'one',
      throttlingRateLimit: 50,
      variables: { kept: '1', dropped: '1' },
      methodSettings: [throttle('GET', 5), throttle('POST', 7), throttle('GET', 9, '/pets/{id}')],
      tags: [
        { key: 'Kept', value: '1' },
        { key: 'Dropped', value: '1' },
      ],
    };
    const changed: apigateway.CfnDeployment.StageDescriptionProperty = {
      description: 'two',
      throttlingRateLimit: 60,
      variables: { kept: '2', added: '2' },
      methodSettings: [throttle('GET', 6), throttle('GET', 8, '/pets/{id}')],
      tags: [
        { key: 'Kept', value: '2' },
        { key: 'Added', value: '2' },
      ],
    };
    const failing: apigateway.CfnDeployment.StageDescriptionProperty = {
      description: 'three',
      variables: { kept: '3', lost: '3', theirs: '3' },
      methodSettings: [throttle('GET', 8), throttle('POST', 8)],
      tags: [{ key: 'Lost', value: '3' }],
    };
    deployment.stageDescription =
      phase === 'before'
        ? before
        : phase === 'removed'
          ? undefined
          : phase === 'later-fails'
            ? failing
            : phase === 'tag-fails'
              ? // API Gateway takes the settings, then refuses the reserved prefix.
                { ...failing, tags: [{ key: 'aws:cdkd-refused', value: '3' }] }
              : phase === 'retagged'
                ? { ...changed, tags: [{ key: 'Kept', value: '9' }] }
                : changed;

    if (phase === 'later-fails') {
      const refused = new cdk.CfnResource(this, 'Refused', {
        type: 'AWS::SSM::Parameter',
        properties: { Name: `/aws/cdkd-refused/${name}`, Type: 'String', Value: 'x' },
      });
      refused.overrideLogicalId('Refused');
      refused.addDependency(deployment);
    }
  }
}
