import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * HOST architecture: under emulation the handler's spawned process can hang the invoke past RIE's
 * timeout.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * util-greetings is deliberately in both Greetings layers at the same path, to test that the last
 * layer wins.
 */
export class LocalInvokeLayersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const greetingsA = new lambda.LayerVersion(this, 'GreetingsA', {
      code: lambda.Code.fromAsset(path.join(__dirname, '../layers/greetings-a')),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      description: 'Layer A — exports greet() that returns a from-layer-A: prefix',
    });

    const greetingsB = new lambda.LayerVersion(this, 'GreetingsB', {
      code: lambda.Code.fromAsset(path.join(__dirname, '../layers/greetings-b')),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      description: 'Layer B — same path as A but returns a from-layer-B: prefix (last-wins)',
    });

    const counters = new lambda.LayerVersion(this, 'Counters', {
      code: lambda.Code.fromAsset(path.join(__dirname, '../layers/counters')),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      description: 'Layer C — disjoint path; proves multi-layer stacking',
    });

    new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      // Order matters: GreetingsB must follow GreetingsA to win on the shared `util-greetings`
      // path.
      layers: [greetingsA, greetingsB, counters],
      timeout: cdk.Duration.seconds(10),
    });

    // Partition and region deliberately disagree: test 4 asserts this literal ARN is refused
    // before any network call.
    new lambda.Function(this, 'MismatchedArnLayerHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      layers: [
        lambda.LayerVersion.fromLayerVersionArn(
          this,
          'MismatchedArnLayer',
          'arn:aws-cn:lambda:us-east-1:111122223333:layer:Mismatched:1'
        ),
      ],
      timeout: cdk.Duration.seconds(10),
    });
  }
}
