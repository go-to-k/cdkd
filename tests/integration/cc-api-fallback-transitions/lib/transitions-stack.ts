import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';

/**
 * AWS refuses Body beside Name/ProtocolType on a Cloud Control write. Keep API names equal to
 * info.title: teardown sweeps by name.
 */

const PROBE_PATH = '/cdkd-2648-probe';

function openApiBody(title: string): Record<string, unknown> {
  return {
    openapi: '3.0.1',
    info: { title, version: '1.0' },
    paths: {
      [PROBE_PATH]: {
        get: {
          responses: { '200': { description: 'ok' } },
          // HTTP APIs accept only HTTP_PROXY / AWS_PROXY integrations (MOCK is REST-only).
          'x-amazon-apigateway-integration': {
            type: 'http_proxy',
            httpMethod: 'GET',
            uri: 'https://example.com',
            payloadFormatVersion: '1.0',
          },
        },
      },
    },
  };
}

/** Name and ProtocolType are required: the SDK provider's CreateApi needs them, and it drops Body. */
export class OverrideStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const name = 'cdkd-cc-api-override-probe';
    new apigwv2.CfnApi(this, 'OverrideProbe', {
      name,
      protocolType: 'HTTP',
      body: openApiBody(name),
    });
  }
}

export class UpdateTransitionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const includeSdkUnwired = process.env['CDKD_INTEG_USE_SDK_UNWIRED'] === 'true';

    const name = 'cdkd-cc-api-transition-probe';
    new apigwv2.CfnApi(
      this,
      'TransitionProbe',
      includeSdkUnwired ? { body: openApiBody(name) } : { name, protocolType: 'HTTP' }
    );
  }
}
