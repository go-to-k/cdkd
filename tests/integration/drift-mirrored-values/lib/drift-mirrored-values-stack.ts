import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * AWS reads a value declared at the top level back inside another property too (#9684): the
 * verification texts of a user pool, and the connection settings of two DMS engines.
 *
 * covers: AWS::Cognito::UserPool, AWS::DMS::Endpoint
 */
export class DriftMirroredValuesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'v1';
    const name = `cdkd-mirrored-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;
    // `fail` also declares the copies, then breaks on a resource that waits for both.
    const fail = phase === 'fail';
    // `removed` drops the pools' texts and keeps the endpoints at v2.
    const removed = phase === 'removed';
    const text = (value: string) => (removed ? undefined : value);
    const pool = (logicalId: string) => {
      const resource = new cdk.CfnResource(this, logicalId, {
        type: 'AWS::Cognito::UserPool',
        properties: {
          UserPoolName: `${name}-${logicalId}`,
          UserPoolTags: { Probe: 'declared' },
          AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
          EmailVerificationSubject: text(phase),
          EmailVerificationMessage: text(`${phase} {####}`),
          SmsVerificationMessage: text(`${phase} {####}`),
          VerificationMessageTemplate: {
            DefaultEmailOption: 'CONFIRM_WITH_CODE',
            ...(fail
              ? {
                  EmailSubject: phase,
                  EmailMessage: `${phase} {####}`,
                  SmsMessage: `${phase} {####}`,
                }
              : {}),
          },
        },
      });
      resource.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      resource.overrideLogicalId(logicalId);
      return resource;
    };
    const sdkPool = pool('Pool');
    // Moved to Cloud Control (`--recreate-via-cc-api`).
    const ccPool = pool('CcPool');

    const version = removed ? 'v2' : phase;
    const endpoint = (logicalId: string, engine: string, settings: Record<string, unknown>) => {
      const resource = new cdk.CfnResource(this, logicalId, {
        type: 'AWS::DMS::Endpoint',
        properties: {
          EndpointType: 'source',
          EndpointIdentifier: `${name}-${engine}`,
          EngineName: engine,
          ServerName: `${version}.example.com`,
          Port: version === 'v1' ? 1001 : 1002,
          DatabaseName: `db${version}`,
          Username: `user${version}`,
          Password: 'not-a-real-credential',
          ...settings,
        },
      });
      resource.overrideLogicalId(logicalId);
      return resource;
    };
    endpoint('SqlServer', 'sqlserver', { MicrosoftSqlServerSettings: { BcpPacketSize: 8192 } });
    // The other way around: the connection is declared in the block only.
    const nested = (logicalId: string, engine: string, block: string) => {
      const resource = new cdk.CfnResource(this, logicalId, {
        type: 'AWS::DMS::Endpoint',
        properties: {
          EndpointType: 'source',
          EndpointIdentifier: `${name}-nested-${engine}`,
          EngineName: engine,
          [block]: {
            ServerName: `${version}.example.com`,
            Port: version === 'v1' ? 1001 : 1002,
            DatabaseName: `db${version}`,
            Username: `user${version}`,
            Password: 'not-a-real-credential',
          },
        },
      });
      resource.overrideLogicalId(logicalId);
    };
    nested('MongoNested', 'mongodb', 'MongoDbSettings');
    nested('SqlServerNested', 'sqlserver', 'MicrosoftSqlServerSettings');
    endpoint('Mongo', 'mongodb', { MongoDbSettings: { NestingLevel: 'none' } });

    if (fail) {
      // Cognito refuses a space in a group name, so nothing is created.
      const group = new cdk.CfnResource(this, 'InvalidGroup', {
        type: 'AWS::Cognito::UserPoolGroup',
        properties: { UserPoolId: sdkPool.ref, GroupName: 'invalid group' },
      });
      group.node.addDependency(
        ccPool,
        ...['SqlServer', 'Mongo', 'SqlServerNested', 'MongoNested'].map((id) => this.node.findChild(id))
      );
    }
  }
}
