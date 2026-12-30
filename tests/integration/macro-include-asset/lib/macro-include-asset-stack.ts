import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as assets from 'aws-cdk-lib/aws-s3-assets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

const run = process.env.CDKD_TEST_RUN;
if (!run) throw new Error('CDKD_TEST_RUN must be set: a snippet published before proves nothing');
const path = process.env.CDKD_TEST_UPDATE === 'true' ? '/orders-v2' : '/orders';

/** The snippet's text is unique to the run, so its asset key is in no bucket yet. */
function snippet(scope: Construct, id: string, file: string, body: string): string {
  const dir = join(process.cwd(), 'snippets.generated');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), body);
  return new assets.Asset(scope, id, { path: join(dir, file) }).s3ObjectUrl;
}

class IncludingNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);
    const location = snippet(
      this,
      'Snippet',
      'nested.json',
      JSON.stringify({
        VisibilityTimeout: path === '/orders' ? 40 : 50,
        Tags: [{ Key: 'run', Value: run }],
      })
    );
    const queue = new sqs.CfnQueue(this, 'Queue');
    queue.addPropertyOverride('Fn::Transform', {
      Name: 'AWS::Include',
      Parameters: { Location: location },
    });
  }
}

export class MacroIncludeAssetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const spec = snippet(
      this,
      'Spec',
      'openapi.yaml',
      `openapi: "3.0.1"
info:
  title: "${run}"
  version: "1.0"
paths:
  ${path}:
    get:
      responses:
        "200":
          description: ok
      x-amazon-apigateway-integration:
        type: mock
        requestTemplates:
          application/json: '{"statusCode": 200}'
        responses:
          default:
            statusCode: "200"
`
    );
    new apigateway.SpecRestApi(this, 'Api', {
      apiDefinition: apigateway.ApiDefinition.fromInline(
        cdk.Fn.transform('AWS::Include', { Location: spec })
      ),
      deploy: false,
      cloudWatchRole: false,
    });

    // A top-level include replaces a section the template also has, so it brings Outputs.
    const outputs = snippet(
      this,
      'OutputsSnippet',
      'outputs.json',
      JSON.stringify({ Outputs: { Included: { Value: `${run}:${path}` } } })
    );
    this.addTransform({
      Name: 'AWS::Include',
      Parameters: { Location: outputs },
    } as unknown as string);

    new IncludingNestedStack(this, 'Nested');
  }
}
