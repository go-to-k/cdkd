import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * The profile Name must change with Type: AppConfig names are unique per app and replacement
 * creates first.
 * covers: AWS::AppConfig::Application
 * covers: AWS::AppConfig::Environment
 * covers: AWS::AppConfig::ConfigurationProfile
 * covers: AWS::AppConfig::Deployment
 * covers: AWS::SSM::ParameterStrategy
 * covers: AWS::AppConfig::HostedConfigurationVersion
 * covers: AWS::AppConfig::Deployment
 * covers: AWS::SSM::Parameter
 */
export class AppConfigStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    const app = new appconfig.CfnApplication(this, 'App', { name: `${id}-app` });

    const environment = new appconfig.CfnEnvironment(this, 'Env', {
      applicationId: app.ref,
      name: `${id}-env`,
      ...(process.env.CDKD_TEST_REMOVAL !== 'true' && { description: 'desc A' }),
    });

    const profile = new appconfig.CfnConfigurationProfile(this, 'Profile', {
      applicationId: app.ref,
      name: `${id}-profile`,
      locationUri: 'hosted',
      type: 'AWS.Freeform',
    });

    const strategy = new appconfig.CfnDeploymentStrategy(this, 'Strategy', {
      name: `${id}-strategy`,
      // Long enough for the second deployment to meet the first (#9927).
      deploymentDurationInMinutes: 1,
      growthFactor: 100,
      finalBakeTimeInMinutes: 0,
      replicateTo: 'NONE',
    });

    const version = new appconfig.CfnHostedConfigurationVersion(this, 'Version', {
      applicationId: app.ref,
      configurationProfileId: profile.ref,
      contentType: 'application/json',
      content: JSON.stringify({ feature: updating ? 'v2' : 'v1', enabled: true }),
    });

    const deployment = new appconfig.CfnDeployment(this, 'Deployment', {
      applicationId: app.ref,
      environmentId: environment.ref,
      configurationProfileId: profile.ref,
      configurationVersion: version.ref,
      deploymentStrategyId: strategy.ref,
    });
    deployment.addDependency(version);

    const limitsProfile = new appconfig.CfnConfigurationProfile(this, 'LimitsProfile', {
      applicationId: app.ref,
      name: `${id}-limits`,
      locationUri: 'hosted',
    });
    const limitsVersion = new appconfig.CfnHostedConfigurationVersion(this, 'LimitsVersion', {
      applicationId: app.ref,
      configurationProfileId: limitsProfile.ref,
      contentType: 'application/json',
      content: JSON.stringify({ limit: 10 }),
    });
    new appconfig.CfnDeployment(this, 'LimitsDeployment', {
      applicationId: app.ref,
      environmentId: environment.ref,
      configurationProfileId: limitsProfile.ref,
      configurationVersion: limitsVersion.ref,
      deploymentStrategyId: strategy.ref,
    });

    const flagsType = process.env.CDKD_TEST_PROFILE_TYPE_CHANGE === 'true';
    const flagsTypeRemoved = process.env.CDKD_TEST_PROFILE_TYPE_REMOVED === 'true';
    const flagsProfile = new appconfig.CfnConfigurationProfile(this, 'FlagsProfile', {
      applicationId: app.ref,
      name: `${id}-flags-${flagsType ? 'ff' : 'free'}`,
      locationUri: 'hosted',
      type: flagsTypeRemoved
        ? undefined
        : flagsType
          ? 'AWS.AppConfig.FeatureFlags'
          : 'AWS.Freeform',
    });
    new ssm.CfnParameter(this, 'FlagsProfileIdParam', {
      name: `/${id}/flags-profile-id`,
      type: 'String',
      value: flagsProfile.ref,
    });

    new cdk.CfnOutput(this, 'AppId', { value: app.ref });
    new cdk.CfnOutput(this, 'EnvId', { value: environment.ref });
    new cdk.CfnOutput(this, 'ProfileId', { value: profile.ref });
    new cdk.CfnOutput(this, 'VersionNumber', { value: version.ref });
  }
}
