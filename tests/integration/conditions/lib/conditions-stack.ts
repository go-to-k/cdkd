import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * CloudFormation Conditions example stack
 *
 * This example demonstrates how to use CloudFormation Conditions with cdkd.
 * It shows:
 * - CfnParameter for user input
 * - CfnCondition with Fn::Equals
 * - Conditional resource creation with Fn::If
 * - Conditional properties based on conditions
 */
export class ConditionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Create a parameter to determine the environment
    const environmentParam = new cdk.CfnParameter(this, 'Environment', {
      type: 'String',
      default: 'Development',
      allowedValues: ['Development', 'Production'],
      description: 'Environment type for the stack',
    });

    // Create a parameter for bucket versioning
    const enableVersioningParam = new cdk.CfnParameter(this, 'EnableVersioning', {
      type: 'String',
      default: 'false',
      allowedValues: ['true', 'false'],
      description: 'Enable versioning for S3 buckets',
    });

    // Condition: Is this a production environment?
    const isProduction = new cdk.CfnCondition(this, 'IsProduction', {
      expression: cdk.Fn.conditionEquals(
        environmentParam.valueAsString,
        'Production'
      ),
    });

    // Condition: Should we enable versioning?
    const shouldEnableVersioning = new cdk.CfnCondition(this, 'ShouldEnableVersioning', {
      expression: cdk.Fn.conditionEquals(
        enableVersioningParam.valueAsString,
        'true'
      ),
    });

    // Condition: Production AND Versioning enabled
    const productionWithVersioning = new cdk.CfnCondition(this, 'ProductionWithVersioning', {
      expression: cdk.Fn.conditionAnd(isProduction, shouldEnableVersioning),
    });

    // CloudFormation compares a Number parameter as the text it was given: the JSON Default 0
    // equals '0', and the Default '1.50' equals '1.50' but not '1.5'.
    const replicasParam = new cdk.CfnParameter(this, 'Replicas', { type: 'Number', default: 0 });
    const ratioParam = new cdk.CfnParameter(this, 'Ratio', { type: 'Number', default: '1.50' });
    const numberArms: Array<[string, cdk.CfnParameter, string]> = [
      ['ReplicasIsZero', replicasParam, '0'],
      ['RatioAsGiven', ratioParam, '1.50'],
      ['RatioCanonical', ratioParam, '1.5'],
    ];
    for (const [name, param, text] of numberArms) {
      const condition = new cdk.CfnCondition(this, name, {
        expression: cdk.Fn.conditionEquals(param.valueAsString, text),
      });
      const marker = new ssm.CfnParameter(this, `${name}Marker`, {
        name: `/cdkd-integ/${this.stackName}/${name}`,
        type: 'String',
        value: text,
      });
      marker.cfnOptions.condition = condition;
    }

    // Text built from a NoEcho Number is the text given ('007'), not its number (7); the marker's
    // literal '007' must reach state unmasked, as the parameter's text is no redaction needle.
    const secretParam = new cdk.CfnParameter(this, 'SecretCount', {
      type: 'Number',
      noEcho: true,
      default: '007',
    });
    new cdk.CfnMapping(this, 'Pads', {
      mapping: { '007': { Hit: 'text' }, '7': { Hit: 'number' } },
    });
    const secretArms: Array<[string, unknown]> = [
      ['SecretJoined', cdk.Fn.join('', ['n', secretParam.valueAsString])],
      ['SecretMapped', cdk.Fn.findInMap('Pads', secretParam.valueAsString, 'Hit')],
    ];
    const secretExpected: Record<string, string> = { SecretJoined: 'n007', SecretMapped: 'text' };
    for (const [name, operand] of secretArms) {
      const condition = new cdk.CfnCondition(this, name, {
        expression: cdk.Fn.conditionEquals(operand, secretExpected[name]!),
      });
      const marker = new ssm.CfnParameter(this, `${name}Marker`, {
        name: `/cdkd-integ/${this.stackName}/${name}`,
        type: 'String',
        value: '007',
      });
      marker.cfnOptions.condition = condition;
    }

    // Create a basic bucket (always created)
    const basicBucket = new s3.Bucket(this, 'BasicBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    // Add conditional tags based on environment
    cdk.Tags.of(basicBucket).add('Environment', environmentParam.valueAsString);
    cdk.Tags.of(basicBucket).add('Project', 'cdkd-conditions');

    // Create a production-only bucket using CfnBucket with conditions
    const prodBucket = new s3.CfnBucket(this, 'ProductionBucket', {
      bucketName: cdk.Fn.conditionIf(
        isProduction.logicalId,
        `cdkd-prod-bucket-${cdk.Aws.ACCOUNT_ID}`,
        cdk.Aws.NO_VALUE
      ).toString(),
      versioningConfiguration: cdk.Fn.conditionIf(
        shouldEnableVersioning.logicalId,
        {
          status: 'Enabled',
        },
        cdk.Aws.NO_VALUE
      ) as any,
      tags: [
        {
          key: 'Environment',
          value: 'Production',
        },
        {
          key: 'Critical',
          value: 'true',
        },
      ],
    });

    // Apply condition to the production bucket
    prodBucket.cfnOptions.condition = isProduction;

    // Create outputs with conditional values
    new cdk.CfnOutput(this, 'BasicBucketName', {
      value: basicBucket.bucketName,
      description: 'Name of the basic S3 bucket (always created)',
    });

    new cdk.CfnOutput(this, 'ProductionBucketName', {
      value: cdk.Fn.conditionIf(
        isProduction.logicalId,
        prodBucket.ref,
        'Not created (not production environment)'
      ).toString(),
      description: 'Name of the production S3 bucket (conditional)',
    });

    new cdk.CfnOutput(this, 'VersioningStatus', {
      value: cdk.Fn.conditionIf(
        shouldEnableVersioning.logicalId,
        'Enabled',
        'Disabled'
      ).toString(),
      description: 'Versioning status for buckets',
    });

    new cdk.CfnOutput(this, 'EnvironmentType', {
      value: environmentParam.valueAsString,
      description: 'Current environment type',
    });
  }
}
