import * as cdk from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * Small CloudFormation stack — its synthesized template is well under the
 * 51,200-byte UpdateStack TemplateBody limit, so prepareCloudFormationStackRetirement
 * submits the Retain-injected template inline (no S3 round-trip).
 *
 * Resources are deliberately ones cdkd has SDK Provider support for, so the
 * post-migrate `cdkd destroy` exercises the full provider path rather than
 * the Cloud Control API fallback.
 *
 * Extended (PR #332 regression guard) with the sub-resource types whose
 * `delete()` reads intrinsic-valued properties from state — the class of
 * bug fixed by PR #332. Pre-#332 `cdkd import` wrote the synth template's
 * Properties literal (including raw `Fn::GetAtt` / `Ref`) verbatim into
 * `state.properties`, and the post-migrate `cdkd destroy` then passed those
 * raw intrinsics to AWS, which rejected them. Three failure patterns from
 * the original bug report (CdkSampleStack):
 *   - `AWS::Lambda::Permission.FunctionName: {Fn::GetAtt: [<Fn>, 'Arn']}`
 *     (auto-emitted by every API Gateway / HttpApi → Lambda integration)
 *   - `AWS::IAM::Policy.Roles[0]: {Ref: <Role>}`
 *     (auto-emitted by every CDK L2 grant — e.g. `bucket.grantRead(role)`
 *     or the auto-delete-objects Lambda's execution role policy)
 *   - `Custom::S3AutoDeleteObjects.ServiceToken: {Fn::GetAtt: [<Fn>, 'Arn']}`
 *     (auto-emitted by `autoDeleteObjects: true` on an S3 Bucket)
 * Adding all three to this fixture ensures the migrate-from-cfn path is
 * structurally covered against this regression class going forward.
 *
 * Also extended (PR #331 regression guard) with an `AWS::ECR::Repository`
 * referenced via `repo.repositoryArn` in an IAM policy statement. Pre-#331
 * the resolver had no per-type Arn handler for `AWS::ECR::Repository`, so
 * `Fn::GetAtt: [<EcrRepo>, 'Arn']` fell through to the default branch and
 * returned the bare physicalId (the repo name). `cdkd diff` against
 * imported state emitted `Unknown attribute Arn for resource type
 * AWS::ECR::Repository, returning physical ID`, and downstream
 * `Fn::Split(':', physicalId)` produced a 1-element array that triggered
 * `Fn::Select(N, ...)` out-of-bounds warnings. Post-#331 the resolver
 * returns `arn:${partition}:ecr:${region}:${accountId}:repository/${id}`.
 * The integ's `verify.sh` adds a `cdkd diff` step that asserts neither
 * warning appears in the output.
 *
 * Also extended (issue #359, regression guard for PRs #354 + #358) with
 * three sub-resource policy types whose `provider.import()` returns
 * `knownPhysicalId` verbatim, and `cdkd import --migrate-from-cloudformation`
 * pre-populates that value from CloudFormation's `DescribeStackResources`
 * — which returns the policy resource NAME (e.g. `MyStack-MyPolicy-XXX`)
 * rather than the operational identifier that the per-type `delete()`
 * expects:
 *   - `AWS::SQS::QueuePolicy` — operational id is the queue URL (PR #354
 *     fix; pre-fix the post-migrate destroy crashed with `Invalid URL` from
 *     `@aws-sdk/middleware-sdk-sqs` queueUrlMiddleware).
 *   - `AWS::SNS::TopicPolicy` — operational id is the comma-joined topic
 *     ARN list (PR #358 fix; pre-fix the AWS SDK rejected the CFn-generated
 *     name as an invalid topic ARN).
 *   - `AWS::S3::BucketPolicy` — operational id is the bucket name (PR #358
 *     fix; pre-fix the AWS SDK rejected the CFn-generated name as an invalid
 *     bucket name).
 * Each provider's `import()` now detects the CFn-generated name shape and
 * falls back to `properties.<Queues[0] | Topics | Bucket>`. Adding these
 * three pairs to the fixture exercises that fallback path end-to-end —
 * unit tests cover the resolver branch against mocked SDKs, this integ
 * covers the round-trip against real AWS.
 */
export class MigrateSmallStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // AppConfig Application + Environment (issue #6848). CloudFormation's
    // PhysicalResourceId for `AWS::AppConfig::Environment` is the bare
    // EnvironmentId, while cdkd records `<ApplicationId>|<EnvironmentId>`;
    // `verify.sh` asserts the migrate adopts it and records the composite id.
    // AppConfig names need not be unique; the Environment refs the
    // Application, so cdkd's destroy deletes the Environment first.
    const appConfigApp = new appconfig.CfnApplication(this, 'AppConfigApp', {
      name: `cdkd-migrate-${cdk.Names.uniqueId(this).slice(-12)}`,
    });
    new appconfig.CfnEnvironment(this, 'AppConfigEnv', {
      applicationId: appConfigApp.ref,
      name: 'cdkd-migrate-env',
    });

    // S3 Bucket with `autoDeleteObjects: true` — auto-emits a
    // `Custom::S3AutoDeleteObjects` resource whose ServiceToken is a raw
    // `Fn::GetAtt` intrinsic. Pre-#332 the post-migrate destroy crashed
    // with `serviceToken.startsWith is not a function`; post-#332 the
    // intrinsic is resolved at import time so destroy sees a real ARN.
    const bucket = new s3.Bucket(this, 'ExampleBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      versioned: true,
    });

    // Deliberately NO custom `name` on the Document. SSM Documents with a
    // custom Name + custom Content fail UpdateStack with "custom-named
    // resource requires replacing" because CFn re-serializes Content
    // internally and detects the round-trip as a Content change — and a
    // custom-named Document can't be replaced (the name would collide
    // with itself). Auto-named, the same quirk makes the retirement's
    // Retain update REPLACE this Document, which is what verify.sh's
    // post-destroy leak check holds cdkd to (issue #4873): state must
    // record the replacement CloudFormation left live, not the copy it
    // superseded.
    new ssm.CfnDocument(this, 'TestDocument', {
      content: {
        schemaVersion: '2.2',
        description: 'cdkd integ — migrate-from-cfn small path',
        mainSteps: [
          {
            action: 'aws:runShellScript',
            name: 'noop',
            inputs: { runCommand: ['echo "migrate-from-cfn small"'] },
          },
        ],
      },
      documentType: 'Command',
    });

    // Lambda + HttpApi route — the HttpLambdaIntegration auto-emits an
    // `AWS::Lambda::Permission` whose `FunctionName` is `{Fn::GetAtt:
    // [<Fn>, 'Arn']}`. This is the first canonical failure shape — pre-#332
    // the post-migrate destroy crashed with "Value '{Fn::GetAtt: ...}' at
    // 'functionName' failed to satisfy constraint".
    const handler = new lambda.Function(this, 'RouteHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ statusCode: 200, body: "ok" });'
      ),
    });

    const httpApi = new apigwv2.HttpApi(this, 'TestHttpApi');
    httpApi.addRoutes({
      path: '/ping',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2Integ.HttpLambdaIntegration('PingIntegration', handler),
    });

    // CDK L2 grant — auto-emits a standalone `AWS::IAM::Policy`
    // (`RouteHandlerServiceRoleDefaultPolicy*`) whose `Roles[0]` is a raw
    // `{Ref: <RoleLogicalId>}` intrinsic. Pre-#332 the post-migrate destroy
    // crashed with "The specified value for roleName is invalid" because
    // the raw intrinsic was passed verbatim to `DeleteRolePolicy`. This
    // is the third canonical failure shape — and the one most likely to
    // bite any non-trivial CDK app since EVERY L2 grant emits a Policy.
    bucket.grantRead(handler);

    // ECR Repository + IAM grant referencing `repo.repositoryArn` —
    // CDK synthesizes this as `Fn::GetAtt: [<EcrRepo>, 'Arn']` inside
    // the IAM policy's `Resource` field. Pre-#331 the resolver had no
    // per-type handler for `AWS::ECR::Repository.Arn` and fell through
    // to the default branch (return physicalId = bare repo name),
    // producing `Unknown attribute Arn for resource type AWS::ECR::Repository`
    // and downstream `Fn::Select` out-of-bounds errors on any CDK
    // pattern that parses the ARN. Post-#331 the resolver returns the
    // real ARN. The integ's `verify.sh` runs `cdkd diff` against the
    // imported state and asserts neither warning appears.
    const ecrRepo = new ecr.Repository(this, 'EcrRepo', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    const ecrConsumer = new iam.Role(this, 'EcrConsumer', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    ecrConsumer.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ecr:GetAuthorizationToken', 'ecr:BatchGetImage'],
        resources: [ecrRepo.repositoryArn],
      })
    );

    // SQS Queue + QueuePolicy (issue #359, PR #354 regression guard) —
    // CDK's `queue.grantSendMessages(servicePrincipal)` auto-emits an
    // `AWS::SQS::QueuePolicy` whose `Queues: [{Ref: <Queue>}]` resolves to
    // the queue URL at deploy time. CloudFormation's `DescribeStackResources`
    // returns the QueuePolicy's resource NAME as `PhysicalResourceId`, which
    // `cdkd import --migrate-from-cloudformation` pre-populates as
    // `knownPhysicalId`. Pre-#354 `provider.import()` returned that name
    // verbatim; the post-migrate destroy then passed it to `SetQueueAttributes`
    // which rejected with `Invalid URL` (the SDK's queueUrlMiddleware refuses
    // any value that does not parse as `https://sqs.<region>.amazonaws.com/...`).
    // Post-#354 the resolver detects the non-URL shape and falls back to
    // `properties.Queues[0]` (the deployed queue URL).
    const exampleQueue = new sqs.Queue(this, 'ExampleQueue', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    exampleQueue.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        principals: [new iam.ServicePrincipal('sns.amazonaws.com')],
        resources: [exampleQueue.queueArn],
      })
    );

    // SNS Topic + TopicPolicy (issue #359, PR #358 regression guard) —
    // CDK's `topic.addToResourcePolicy(...)` auto-emits an
    // `AWS::SNS::TopicPolicy` whose `Topics: [{Ref: <Topic>}]` resolves to
    // the topic ARN at deploy time. cdkd's `create()` stores `physicalId =
    // topics.join(',')` (comma-joined topic ARNs); CFn returns the
    // TopicPolicy's NAME as `PhysicalResourceId`. Pre-#358 the post-migrate
    // destroy fed the CFn-generated name to `SetTopicAttributes` which
    // rejected it as an invalid topic ARN. Post-#358 the resolver detects
    // the non-ARN shape and falls back to `properties.Topics.join(',')`.
    // A CloudFormation PARAMETER WITH NO DEFAULT, and the shape is the point.
    //
    // `prepareCloudFormationStackRetirement` injects `DeletionPolicy: Retain` via
    // UpdateStack, and forwards the source stack's existing Parameters as
    // `UsePreviousValue: true`. Without that forwarding CloudFormation falls
    // back to defaults -- and a parameter with NO default has none, so the
    // update is REJECTED and the whole retire fails. That is why the value is
    // omitted here rather than given a default: a defaulted parameter would
    // still update (silently, with the default substituted), so it would not
    // discriminate the missing-forwarding case.
    //
    // The behaviour was found by a real-AWS run of the `migrate-from-bare-cfn`
    // fixture, whose hand-authored template carried a `ResourceSuffix`
    // parameter. That fixture was retired with `cdkd migrate` (issue #2572),
    // leaving the forwarding covered by unit tests only -- against a MOCK of
    // CloudFormation, which cannot falsify a claim about what CloudFormation
    // does with `UsePreviousValue`. Issue #2587 is that gap; this restores the
    // real-AWS half inside a fixture that already runs the retire path.
    //
    // Referenced from an OUTPUT, never from a resource property, and that is
    // the load-bearing half. CloudFormation requires a value for every
    // DECLARED parameter on UpdateStack regardless of where it is used, so an
    // output reference discriminates exactly as well — while a reference from
    // a resource property does NOT survive `cdkd import`: the import binds
    // properties from the template, cannot resolve a no-default `Ref`, and
    // records the raw intrinsic with a warning ("Failed to resolve intrinsics
    // in Properties for imported resource ... Ref TopicDisplayName not
    // found"). Measured: wiring it to the topic's `displayName` made the
    // CLEAN run emit that warning twice while still passing, i.e. it added
    // noise to a previously quiet fixture and put an unresolved intrinsic into
    // state, for no extra discrimination.
    const retireParameterProbe = new cdk.CfnParameter(this, 'TopicDisplayName', {
      type: 'String',
      description:
        'No default, on purpose: it is what makes a missing UsePreviousValue ' +
        'forwarding fail the retire UpdateStack instead of passing silently.',
    });
    new cdk.CfnOutput(this, 'RetireParameterProbe', {
      value: retireParameterProbe.valueAsString,
      description:
        'Consumes the parameter so it is not merely declared; the retire path ' +
        'is what this exists to exercise, not the output.',
    });

    const exampleTopic = new sns.Topic(this, 'ExampleTopic', {});
    exampleTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['sns:Publish'],
        principals: [new iam.ServicePrincipal('events.amazonaws.com')],
        resources: [exampleTopic.topicArn],
      })
    );

    // S3 Bucket + BucketPolicy (issue #359, PR #358 regression guard) —
    // `bucket.addToResourcePolicy(...)` auto-emits an `AWS::S3::BucketPolicy`
    // whose `Bucket: {Ref: <Bucket>}` resolves to the bucket name at deploy
    // time. cdkd's `create()` stores `physicalId = properties.Bucket` (the
    // bucket name); CFn returns the BucketPolicy's NAME as
    // `PhysicalResourceId`. Pre-#358 the post-migrate destroy fed the
    // CFn-generated name to `DeleteBucketPolicy` which rejected it as an
    // invalid bucket name. Post-#358 the resolver detects the non-bucket-name
    // shape (uppercase chars / over 63 chars / reserved suffix) and falls
    // back to `properties.Bucket`.
    //
    // Reuses a NEW bucket (not the existing `ExampleBucket` autoDeleteObjects
    // one) so the BucketPolicy is the bucket's only policy resource and the
    // import round-trip is unambiguous.
    const policyBucket = new s3.Bucket(this, 'PolicyBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    policyBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
        resources: [policyBucket.arnForObjects('*')],
      })
    );
  }
}
