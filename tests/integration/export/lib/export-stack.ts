import * as cdk from 'aws-cdk-lib';
import * as path from 'node:path';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as apigwv2_integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

/**
 * Integ-test stack for `cdkd export`. Covers the code paths the export
 * series exercises:
 *
 *   - Single-key importable resources (`AWS::S3::Bucket`,
 *     `AWS::IAM::Role`, `AWS::SNS::Topic`, `AWS::Lambda::Function`).
 *   - Composite-id splitters via an HTTP API: `AWS::ApiGatewayV2::Api`
 *     (single-key), `AWS::ApiGatewayV2::Integration` / `Route` /
 *     `AWS::Lambda::Permission` (composite, narrow propertiesOverlay), and
 *     the auto-emitted `$default` `AWS::ApiGatewayV2::Stage` (composite,
 *     whole-map overlay), imported in place rather than pre-deleted and
 *     re-created (issue #1772).
 *   - IMPORT-unsupported but CFn-createable types: the inline
 *     `AWS::IAM::Policy` (no `read` handler in the CFn schema). Exercises
 *     the pre-delete + phase-2 CREATE path closed by cdkd issue #307.
 *   - Custom Resource (`Custom::*`) that goes through the phase-2
 *     CREATE path when --include-non-importable is set. The backing
 *     Lambda is itself imported in phase 1; the CR's onCreate / onUpdate
 *     handler is idempotent (just returns a fixed PhysicalResourceId).
 *
 * Notable design choices:
 *
 *   - Most resources use explicit physical names (`bucketName`,
 *     `roleName`, `functionName`, `apiName`) so the post-export `cdk
 *     deploy` does NOT propose a replacement on the
 *     auto-generated-name-vs-stored-name diff. The fixture gives each run its own
 *     bucket name and keeps it across syntheses.
 *
 *   - **`Topic` has NO explicit `topicName`** — exercises the auto-gen
 *     name path that issue [#319] fixed. Pre-#319 cdkd's overlay baked
 *     the cdkd-prefixed auto-gen name into the post-export CFn template
 *     (`Properties.TopicName: 'CdkdExportExample-...'`), while CDK
 *     synth produced `Properties.TopicName: <absent>` → post-export
 *     `cdk diff` proposed REPLACE on the Topic (and every other
 *     auto-named resource in a real-world stack). Post-#319 the overlay
 *     is conditional and skipped when synth's Properties value is
 *     absent → diff is clean. The HttpApi sub-resources (Integration /
 *     Route / Permission) similarly exercise the composite-id intrinsic
 *     path: pre-#319 their `Properties.ApiId: {Ref: 'HttpApi...'}`
 *     intrinsic was overwritten with the resolved literal `'u0phtuyyde'`
 *     → cdk diff saw literal vs intrinsic shape mismatch → REPLACE.
 *     Post-#319 the intrinsic is preserved → diff is clean.
 *
 *   - RemovalPolicy.DESTROY everywhere so the CFn DeleteStack at the
 *     end of `verify.sh` tears down every AWS resource. Without this,
 *     CFn would leak S3 buckets / Lambdas across integ runs.
 */
export class ExportStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // The same construct path produces the same suffix across runs.
    const suffix = cdk.Names.uniqueResourceName(this, { maxLength: 8 }).toLowerCase();

    // Template-declared parameter used by the `parameter-override` variant
    // of `verify.sh` to exercise `cdkd export --parameter Key=Value`.
    // The default value covers every other variant (deploy / export uses
    // the default, no override needed). Emitted as a CfnOutput so the
    // synth template references the parameter and CDK doesn't prune it.
    const envParam = new cdk.CfnParameter(this, 'Environment', {
      type: 'String',
      default: 'test',
      description: 'Environment name (used by parameter-override variant).',
    });

    // ── Single-key importable resources ────────────────────────────
    const bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-export-test-${process.env['CDKD_TEST_EXPORT_BUCKET_ID'] ?? suffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
      versioned: false,
    });

    // No `topicName` — tests the auto-gen-name path that #319 fixed.
    // cdkd's deploy generates a prefixed name like
    // `cdkdexportexample-topic12345` on AWS; without the #319 fix, the
    // post-export cdk diff would propose REPLACE on `TopicName`
    // (cdkd-prefixed literal in CFn template vs absent in CDK synth).
    const topic = new sns.Topic(this, 'Topic');

    // ── Custom Resource backing Lambda (phase 1 import) ─────────────
    // The Provider framework generates an additional CR Lambda; we
    // pick the simpler `AwsCustomResource` path which uses a SINGLE
    // SDK-call Lambda for both onCreate and onDelete.
    const role = new iam.Role(this, 'CRRole', {
      roleName: `cdkd-export-test-${suffix}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    // ── Inline IAM Policy (IMPORT-unsupported recreate path) ───────
    // `AWS::IAM::Policy` is the type CDK emits for L2 grants like ECS
    // Task Execution Role's ECR-pull policy. CFn schema reports it with
    // `handlers: ['create', 'delete', 'update']` — no read/list, so it's
    // not IMPORT-able. cdkd auto-handles via pre-delete + phase-2-CREATE
    // (same mechanism as Stage). Inline `new iam.Policy(...)` with
    // `roles: [role]` produces this exact CFn type. Brief permission gap
    // between the SDK DeleteRolePolicy and CFn's phase-2 PutRolePolicy.
    new iam.Policy(this, 'InlinePolicy', {
      policyName: `cdkd-export-inline-${suffix}`,
      statements: [
        new iam.PolicyStatement({
          actions: ['logs:PutLogEvents'],
          resources: ['*'],
        }),
      ],
      roles: [role],
    });

    // Trivial idempotent backing Lambda. Works under BOTH cdkd's
    // Custom Resource invocation (which can use the return value as
    // the response payload) AND real CloudFormation's Custom Resource
    // protocol — the handler PUTs a cfn-response to event.ResponseURL
    // so the CFn-side phase-2 UPDATE / rollback / future cdk-deploy
    // can finish without timing out at the 1-hour ceiling.
    const handler = new lambda.Function(this, 'CRHandler', {
      functionName: `cdkd-export-test-${suffix}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      role,
      code: lambda.Code.fromInline(`
        const https = require('https');
        const url = require('url');
        exports.handler = async (event) => {
          console.log('CR event:', JSON.stringify(event));
          const physicalId = 'cdkd-export-test-cr-${suffix}';
          if (event.ResponseURL) {
            const responseBody = JSON.stringify({
              Status: 'SUCCESS',
              Reason: 'OK',
              PhysicalResourceId: physicalId,
              StackId: event.StackId,
              RequestId: event.RequestId,
              LogicalResourceId: event.LogicalResourceId,
              Data: { Ack: 'ok' },
            });
            const parsedUrl = url.parse(event.ResponseURL);
            await new Promise((resolve, reject) => {
              const req = https.request(
                {
                  hostname: parsedUrl.hostname,
                  port: 443,
                  path: parsedUrl.path,
                  method: 'PUT',
                  headers: {
                    'content-type': '',
                    'content-length': responseBody.length,
                  },
                },
                (res) => {
                  res.on('data', () => {});
                  res.on('end', () => resolve());
                }
              );
              req.on('error', reject);
              req.write(responseBody);
              req.end();
            });
          }
          // Idempotent return value (cdkd's return-value fast path).
          return { PhysicalResourceId: physicalId, Data: { Ack: 'ok' } };
        };
      `),
      timeout: cdk.Duration.seconds(30),
    });

    // ── The Custom::* resource itself (phase 2 CREATE) ──────────────
    // Forces a Custom:: resource type via a Provider with explicit
    // serviceToken pointing at the same-stack Lambda. The cdkd
    // Custom Resource provider invokes the Lambda directly via the
    // same protocol CFn uses, so the phase-2 CREATE in CFn just
    // re-runs the same onCreate.
    new cdk.CustomResource(this, 'TestCR', {
      serviceToken: handler.functionArn,
      properties: {
        // Pinning a property so any future template-shape regression
        // surfaces as a CFn UPDATE rejection rather than silent drift.
        Marker: 'cdkd-export-integ',
        BucketName: bucket.bucketName,
        TopicArn: topic.topicArn,
      },
    });

    // ── A granted Lambda and a BucketDeployment (go-to-k/cdkd#7434, #7435) ──
    // `bucket.grantRead(worker)` gives the function's auto-created role a
    // `WorkerServiceRoleDefaultPolicy` (an `AWS::IAM::Policy`, pre-deleted and
    // re-CREATEd by phase 2), and CDK puts `DependsOn` on that policy onto the
    // function: the phase-1 IMPORT template must drop it, or CloudFormation
    // refuses it as an unresolved dependency (#7434). The BucketDeployment's
    // handler has the same shape. Its `Custom::CDKBucketDeployment` is
    // CREATEd by phase 2 and copies its asset from the location the template
    // names (the CDK bootstrap bucket), so the export must publish the asset
    // there before it changes anything — else phase 2 fails after the inline
    // policies were removed (#7435). verify.sh step 4e asserts both the
    // role's inline policy and the deployed object after the export.
    const worker = new lambda.Function(this, 'Worker', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => 1;'),
    });
    bucket.grantRead(worker);
    const site = new s3deploy.BucketDeployment(this, 'Site', {
      sources: [s3deploy.Source.asset(path.join(import.meta.dirname, '..', 'site'))],
      destinationBucket: bucket,
      destinationKeyPrefix: 'site/',
      // The handler skips emptying a bucket CDK tags as owned (this one), so
      // verify.sh empties the bucket before each teardown.
      retainOnDelete: false,
      // The handler runs on every deploy: a stack-owned group, not a leaked
      // `/aws/lambda/*` one.
      logGroup: new logs.LogGroup(this, 'SiteHandlerLogs', {
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });
    // go-to-k/cdkd#7445: the worker (imported in phase 1) reads the
    // deployment's `DestinationBucketArn` (an `Fn::GetAtt` on the
    // `Custom::CDKBucketDeployment` phase 2 creates), so the phase-1 IMPORT
    // template must carry the value cdkd state records in its place, and
    // phase 2 must put the intrinsic back. verify.sh step 4f asserts both.
    worker.addEnvironment('DEPLOYED_BUCKET', site.deployedBucket.bucketName);

    // ── HTTP API (composite-id splitters) ──
    // Minimal HttpApi → 1 ApiGwV2::Api (single-key import), 1
    // ApiGwV2::Stage ($default, composite import — issue #1772), 1
    // ApiGwV2::Integration (composite import), 1 ApiGwV2::Route
    // (composite import), 1 Lambda::Permission (composite import). The CR
    // handler Lambda is reused as the integration target — same Lambda
    // already imports in phase 1, the Permission grants ApiGwV2 invoke.
    // Exercises composite-id resolution + readOnlyProperties narrowing;
    // verify.sh's step 4d proves the $default Stage is adopted in place.
    const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: `cdkd-export-test-${suffix}`,
    });
    httpApi.addRoutes({
      path: '/echo',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2_integ.HttpLambdaIntegration('EchoIntegration', handler),
    });

    // AppSync GraphQL API + API key (issues #3414, #8816). CloudFormation
    // refused AWS::AppSync::GraphQLApi in an IMPORT changeset when measured on
    // 2026-09-18, so cdkd blocked it by name; it accepted the type by
    // 2026-12-21, and this pair proves the export end to end: the API imports
    // by its recorded `Arn` (COMPOSITE_PHYSICAL_ID_IDENTIFIERS) and the key by
    // its composite `[ApiId, ApiKeyId]` (COMPOSITE_ID_SPLITTERS). L1 only: the
    // L2 always adds a GraphQL schema resource, which has no read handler and
    // would block the export (named without its type literal: the coverage
    // generator reads literals in this file as claimed coverage). The key records a secret, which the
    // versioned-state sweep in verify.sh covers.
    const graphqlApi = new appsync.CfnGraphQLApi(this, 'GraphqlApi', {
      name: `cdkd-export-test-${suffix}`,
      authenticationType: 'API_KEY',
    });
    new appsync.CfnApiKey(this, 'GraphqlApiKey', { apiId: graphqlApi.attrApiId });

    // ── EC2 networking (composite-id splitters, issue #1771) ───────
    // A VPC + Internet Gateway + attachment + route table + default route is
    // the shape essentially every real public-subnet stack has, and it is
    // exactly what `cdkd export` could not migrate: `AWS::EC2::Route` had no
    // COMPOSITE_ID_SPLITTERS entry, and `cdkd export` is all-or-nothing, so ONE
    // unregistered composite type aborted the WHOLE command.
    //
    // It also gives `AWS::EC2::VPCGatewayAttachment` its first live coverage.
    // That entry shipped in #1691 with a guessed `AttachmentType` value
    // (`InternetGateway`), which CloudFormation rejects at changeset-create with
    // `Invalid Attachment Type 'InternetGateway'` — the real value is `IGW`. A
    // splitter's output is only verifiable against real CFn, which is why these
    // resources live here and not only in unit tests.
    //
    // L1 constructs throughout: their template default is `DeletionPolicy:
    // Delete`, so the CFn DeleteStack at the end of verify.sh tears everything
    // down. A private CIDR far from the default VPC's 172.31/16 keeps the run
    // from colliding with anything in the test account.
    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.199.0.0/16',
      tags: [{ key: 'Name', value: `cdkd-export-test-${suffix}` }],
    });
    const igw = new ec2.CfnInternetGateway(this, 'Igw', {
      tags: [{ key: 'Name', value: `cdkd-export-test-${suffix}` }],
    });
    const igwAttachment = new ec2.CfnVPCGatewayAttachment(this, 'IgwAttachment', {
      vpcId: vpc.ref,
      internetGatewayId: igw.ref,
    });
    const routeTable = new ec2.CfnRouteTable(this, 'RouteTable', { vpcId: vpc.ref });

    // cdkd stores the CC primaryIdentifier joined: `<Id>|<VpcId>`; CFn
    // identifies it by [Id, VpcId] with `Id` read-only, so the overlay narrows
    // to `VpcId`. This resource is the WHOLE POINT of the arm: before issue
    // #1788 registered its splitter, an `AWS::EC2::VPCCidrBlock` anywhere in
    // the stack aborted the entire `cdkd export` command with "add an entry to
    // COMPOSITE_ID_SPLITTERS" — so the fixture could not carry one, and this
    // comment block used to say exactly that. Amazon-provided IPv6 needs no
    // BYOIP pool and costs nothing.
    const ipv6Cidr = new ec2.CfnVPCCidrBlock(this, 'Ipv6Cidr', {
      vpcId: vpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });

    // cdkd stores `<routeTableId>|<destination>`; CFn identifies the route by
    // [RouteTableId, CidrBlock], where `CidrBlock` carries whichever destination
    // the route declares — measured live across all three destination shapes.
    // BOTH arms are covered now: the IPv6 one was blocked until #1788, because
    // a `DestinationIpv6CidrBlock` route needs the VPC to carry an IPv6 CIDR,
    // which needs the `AWS::EC2::VPCCidrBlock` above. The remaining shape
    // (`DestinationPrefixListId`) stays pinned by unit tests — it needs a
    // managed prefix list, which is a per-account resource this fixture would
    // have to create and tear down for no additional splitter coverage.
    const defaultRoute = new ec2.CfnRoute(this, 'DefaultRoute', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: '0.0.0.0/0',
      gatewayId: igw.ref,
    });
    defaultRoute.addDependency(igwAttachment);

    const defaultRouteV6 = new ec2.CfnRoute(this, 'DefaultRouteV6', {
      routeTableId: routeTable.ref,
      destinationIpv6CidrBlock: '::/0',
      gatewayId: igw.ref,
    });
    defaultRouteV6.addDependency(igwAttachment);
    // The IPv6 CIDR must be ASSOCIATED before a ::/0 route can reference it.
    defaultRouteV6.addDependency(ipv6Cidr);

    // cdkd stores `<publicIp>|<allocationId>`; CFn identifies the EIP by
    // [PublicIp, AllocationId] and BOTH are read-only, so its splitter is the
    // one that must overlay NOTHING onto the template's Properties.
    new ec2.CfnEIP(this, 'Eip', {
      domain: 'vpc',
      tags: [{ key: 'Name', value: `cdkd-export-test-${suffix}` }],
    });

    // ── Standalone security-group ingress (COMPOSITE_PHYSICAL_ID_IDENTIFIERS, #1761) ──
    // A different family from the four above: cdkd's physicalId is the
    // composite `<groupId>|<ipProtocol>|<fromPort>|<toPort>` its own revoke call
    // needs, while CFn's primaryIdentifier is the SINGLE read-only field `Id`
    // holding the `sgr-…` rule id AWS mints — which is not any segment of that
    // composite. So the identifier cannot be SPLIT out of the physical id; it is
    // resolved from the `Id` attribute `EC2Provider` records (issue #1761), and
    // only a real IMPORT changeset proves CFn accepts it.
    //
    // This is the first member of `COMPOSITE_PHYSICAL_ID_IDENTIFIERS` in this
    // fixture — its three ARN-shaped siblings (the two AppSync children and the
    // S3 Tables table) are still unit-tested only. Deliberately not spelled as
    // type literals: the integ coverage-matrix generator scans this file for
    // fully-qualified CloudFormation type names and would count any it finds as
    // covered here — including a placeholder written to explain the rule, which
    // is how the previous wording landed itself in `unknownTypesInIntegs`.
    const ingressSg = new ec2.CfnSecurityGroup(this, 'IngressSg', {
      groupDescription: `cdkd-export-test-${suffix} sgr- identifier probe`,
      vpcId: vpc.ref,
    });
    new ec2.CfnSecurityGroupIngress(this, 'SgIngress', {
      groupId: ingressSg.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: '10.199.0.0/16',
      description: 'HTTPS from within the fixture VPC',
    });

    // ── Lambda async-invoke config (composite-id splitter, #1771) ───
    // cdkd stores `<functionName>|<qualifier>`; CFn identifies it by
    // [FunctionName, Qualifier] with NO read-only fields, so unlike the two
    // above it keeps the default whole-map overlay — which is what has to keep
    // CFn's identifier-match check satisfied on the `$LATEST` qualifier.
    new lambda.CfnEventInvokeConfig(this, 'HandlerEventInvokeConfig', {
      functionName: handler.functionName,
      qualifier: '$LATEST',
      maximumRetryAttempts: 1,
    });

    // Outputs exercise the cross-stack-consumer scanner in PR5 (no
    // sibling stack here, so the scan returns empty — exercises the
    // empty-case path).
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'WorkerRoleName', { value: worker.role!.roleName });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'HttpApiUrl', { value: httpApi.apiEndpoint });
    // Surfaces the CfnParameter value so the synth template references
    // the parameter (CDK prunes unreferenced Parameters from the output).
    new cdk.CfnOutput(this, 'EnvironmentValue', { value: envParam.valueAsString });
  }
}
