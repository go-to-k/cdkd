import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as iam from 'aws-cdk-lib/aws-iam';

export class CcApiFallbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Unreferenced on purpose: an SDK-routed sibling for the mixed-routing assertion.
    new iam.Role(this, 'FnRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AWSLambdaBasicExecutionRole'
        ),
      ],
    });

    // HTTP APIs accept only HTTP_PROXY / AWS_PROXY integrations (MOCK is REST-only).
    const probeGet = {
      get: {
        responses: { '200': { description: 'ok' } },
        'x-amazon-apigateway-integration': {
          type: 'http_proxy',
          httpMethod: 'GET',
          uri: 'https://example.com',
          payloadFormatVersion: '1.0',
        },
      },
    };
    // The definition's own `info.description` is deliberate: a reimport writes it over the API's
    // description.
    const bodyEdit = process.env.CC_BODY_EDIT;
    const s3Bucket = process.env.CC_BODY_S3_BUCKET;
    const s3Key = process.env.CC_BODY_S3_KEY;
    const fromS3 = s3Bucket !== undefined && s3Key !== undefined;
    const declares = fromS3 || (bodyEdit !== undefined && Number(bodyEdit) >= 2);
    const rest = process.env.CC_REST_OPTIONS;
    if (rest === 'seed' || rest === 'omit') {
      new cdk.CfnResource(this, 'RestProbe', {
        type: 'AWS::ApiGateway::RestApi',
        properties: {
          Name: 'cdkd-cc-api-fallback-rest-probe',
          Description: rest,
          DisableExecuteApiEndpoint: true,
          EndpointConfiguration: { Types: ['REGIONAL'] },
          ...(rest === 'seed'
            ? { Mode: 'merge', FailOnWarnings: true, Parameters: { endpointConfigurationTypes: 'REGIONAL' } }
            : {}),
        },
      });
    }
    new apigwv2.CfnApi(this, 'SdkUnwiredApi', {
      ...(process.env.CC_HTTP_OPTIONS === '1' ? { basePath: 'ignore', failOnWarnings: false } : {}),
      ...(declares
        ? {
            description: 'cdkd-5260-declared',
            tags: { cdkd5260: fromS3 ? 's3' : `edit-${bodyEdit}` },
          }
        : {}),
      ...(fromS3
        ? { bodyS3Location: { bucket: s3Bucket, key: s3Key } }
        : {
            body: {
              openapi: '3.0.1',
              info: {
                title: 'cdkd-cc-api-fallback-probe',
                version: '1.0',
                ...(declares ? { description: 'cdkd-5260-from-body' } : {}),
              },
              paths: {
                '/cdkd-2473-probe': probeGet,
                ...(bodyEdit ? { [`/cdkd-5260-edit-${bodyEdit}`]: probeGet } : {}),
              },
            },
          }),
    });
  }
}
