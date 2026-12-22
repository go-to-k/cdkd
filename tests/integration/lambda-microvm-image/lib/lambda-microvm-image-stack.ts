import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

/**
 * `CfnResource` on purpose: the fixture's aws-cdk-lib floor (^2.260.0) predates the L1
 * `CfnMicrovmImage`.
 */
export class LambdaMicrovmImageStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const artifactUri = process.env['MICROVM_ARTIFACT_URI'] ?? 's3://REPLACE_ME/artifact.zip';
    const artifactBucket = process.env['MICROVM_ARTIFACT_BUCKET'] ?? 'REPLACE_ME';

    const buildRole = new iam.Role(this, 'BuildRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'cdkd integ: MicroVM image build role',
    });
    // The MicroVM build assumes the role with session tags.
    buildRole.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        actions: ['sts:TagSession'],
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
      })
    );
    buildRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [`arn:aws:s3:::${artifactBucket}/*`],
      })
    );
    buildRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: ['arn:aws:logs:*:*:*'],
      })
    );

    const update = process.env['CDKD_TEST_UPDATE'] === 'true';
    const tags = update
      ? [
          { Key: 'env', Value: 'prod' },
          { Key: 'team', Value: 'infra' },
        ]
      : [{ Key: 'env', Value: 'dev' }];

    const nameSecret = process.env['MICROVM_NAME_SECRET'];
    const name =
      nameSecret !== undefined && nameSecret !== ''
        ? cdk.SecretValue.secretsManager(nameSecret, { jsonField: 'name' }).unsafeUnwrap()
        : 'cdkd-integ-microvm-image';

    // `keep` retains key and DependsOn so destroy retires the key after the image. The key policy
    // must allow Lambda, or image create is refused.
    const kmsMode = process.env['MICROVM_KMS'] ?? '';
    let imageKey: kms.Key | undefined;
    if (kmsMode === 'with' || kmsMode === 'keep') {
      imageKey = new kms.Key(this, 'ImageKey', {
        description: 'cdkd integ: MicroVM image KmsKeyIdentifier (#5825)',
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        pendingWindow: cdk.Duration.days(7),
      });
      imageKey.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'AllowLambdaMicrovmImage',
          principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
          actions: [
            'kms:Decrypt',
            'kms:Encrypt',
            'kms:GenerateDataKey*',
            'kms:ReEncrypt*',
            'kms:DescribeKey',
            'kms:CreateGrant',
          ],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:SourceAccount': cdk.Aws.ACCOUNT_ID } },
        })
      );
      new cdk.CfnOutput(this, 'ImageKeyArn', { value: imageKey.keyArn });
    }

    const image = new cdk.CfnResource(this, 'MicrovmImage', {
      type: 'AWS::Lambda::MicrovmImage',
      properties: {
        Name: name,
        BaseImageArn: cdk.Fn.sub(
          'arn:${AWS::Partition}:lambda:${AWS::Region}:aws:microvm-image:al2023-1'
        ),
        BuildRoleArn: buildRole.roleArn,
        CodeArtifact: { Uri: artifactUri },
        Description: 'cdkd integ MicroVM image',
        CpuConfigurations: [{ Architecture: 'ARM_64' }],
        Resources: [{ MinimumMemoryInMiB: 4096 }],
        Tags: tags,
        ...(kmsMode === 'with' && imageKey ? { KmsKeyIdentifier: imageKey.keyArn } : {}),
      },
    });
    if (imageKey) image.node.addDependency(imageKey);

    new cdk.CfnOutput(this, 'MicrovmImageArn', {
      value: image.getAtt('ImageArn').toString(),
    });
  }
}
