import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** covers: AWS::IAM::ManagedPolicy, AWS::IAM::Role, AWS::CertificateManager::Certificate */
export class ReplacedDeleteFailedRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const document = {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Deny', Action: 'logs:CreateLogGroup', Resource: '*' }],
    };

    const holder = new iam.CfnRole(this, 'Holder', {
      roleName: 'cdkd-rdfr-holder',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });

    // The value must not occur in any name, ARN or id of the run, or its mask hides what verify.sh
    // greps for.
    const note = new cdk.CfnParameter(this, 'TargetNote', {
      type: 'String',
      noEcho: true,
      default: 'RdfrNoEchoTargetNote7c1e',
    });
    note.overrideLogicalId('TargetNote');

    const target = new iam.CfnManagedPolicy(this, 'Target', {
      managedPolicyName: `cdkd-rdfr-target-${process.env.TARGET_SUFFIX ?? 'a'}`,
      description: note.valueAsString,
      policyDocument: document,
      roles: [holder.ref],
    });

    // L1: the L2's email validation also emits create-only DomainValidationOptions, so modes would
    // differ in more.
    const certMode = process.env.CERT_MODE;
    const cert =
      certMode === 'dns' || certMode === 'email'
        ? new acm.CfnCertificate(this, 'Cert', {
            domainName: `cdkd-rdfr-${this.stackName.toLowerCase()}.example.test`,
            validationMethod: certMode === 'dns' ? 'DNS' : 'EMAIL',
            // verify.sh's role may delete and tag only certificates carrying this tag.
            tags: [{ key: 'cdkd-integ', value: 'rdfr' }],
          })
        : undefined;

    if (process.env.BREAK === 'true') {
      const breaker = new iam.CfnManagedPolicy(this, 'Breaker', {
        managedPolicyName: 'cdkd-rdfr-breaker',
        policyDocument: document,
      });
      breaker.addDependency(target);
      if (cert !== undefined) breaker.addDependency(cert);
    }
  }
}
