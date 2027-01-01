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

    // Text built from a Number parameter is the text given ('007'), not its number (7).
    const paddedParam = new cdk.CfnParameter(this, 'PaddedCount', { type: 'Number', default: '007' });
    new cdk.CfnMapping(this, 'Pads', {
      mapping: { '007': { Hit: 'text' }, '7': { Hit: 'number' } },
    });
    // An Fn::Select index looks its position up by that text too (#9402): '007' -> 1, '7' -> 0.
    new cdk.CfnMapping(this, 'PadIndex', {
      mapping: { '007': { I: '1' }, '7': { I: '0' } },
    });
    const paddedIndex = cdk.Token.asNumber(cdk.Fn.findInMap('PadIndex', paddedParam.valueAsString, 'I'));
    const paddedArms: Array<[string, unknown, string]> = [
      ['PaddedJoined', cdk.Fn.join('', ['n', paddedParam.valueAsString]), 'n007'],
      ['PaddedMapped', cdk.Fn.findInMap('Pads', paddedParam.valueAsString, 'Hit'), 'text'],
      ['PaddedIndexed', cdk.Fn.select(paddedIndex, ['index-a', 'index-b']), 'index-b'],
    ];
    // A NoEcho Number is compared by its text too (#9396).
    const secretPadParam = new cdk.CfnParameter(this, 'SecretPad', {
      type: 'Number',
      default: '007',
      noEcho: true,
    });
    paddedArms.push(
      ['SecretJoined', cdk.Fn.join('', ['n', secretPadParam.valueAsString]), 'n007'],
      ['SecretMapped', cdk.Fn.findInMap('Pads', secretPadParam.valueAsString, 'Hit'), 'text']
    );
    for (const [name, operand, expected] of paddedArms) {
      const condition = new cdk.CfnCondition(this, name, {
        expression: cdk.Fn.conditionEquals(operand, expected),
      });
      const marker = new ssm.CfnParameter(this, `${name}Marker`, {
        name: `/cdkd-integ/${this.stackName}/${name}`,
        type: 'String',
        value: expected,
      });
      marker.cfnOptions.condition = condition;
    }

    // A property built by Fn::Join / Fn::Sub from a Number parameter holds its given text (#9493).
    const weightsParam = new cdk.CfnParameter(this, 'Weights', {
      type: 'List<Number>',
      default: '1.50,007',
    });
    const textArms: Array<[string, string]> = [
      ['TextSub', cdk.Fn.sub('v${Ratio}')],
      ['TextJoin', cdk.Fn.join('', ['n', paddedParam.valueAsString])],
      ['TextList', cdk.Fn.join(',', weightsParam.valueAsList)],
    ];
    for (const [name, value] of textArms) {
      new ssm.CfnParameter(this, `${name}Value`, {
        name: `/cdkd-integ/${this.stackName}/${name}`,
        type: 'String',
        value,
      });
    }

    // An output and an export name that read a Number parameter publish its given text (#9969).
    new cdk.CfnOutput(this, 'NumberText', {
      value: ratioParam.valueAsString,
      exportName: `${this.stackName}-ratio`,
    });
    new cdk.CfnOutput(this, 'SelectedNumberText', {
      value: cdk.Fn.select(1, weightsParam.valueAsList),
    });
    const exportNumberParam = new cdk.CfnParameter(this, 'ExportNumber', {
      type: 'Number',
      default: '0099690',
    });
    new cdk.CfnOutput(this, 'NumberNamed', {
      value: 'named',
      exportName: exportNumberParam.valueAsString,
    });

    // An Fn::Select at a computed index picks a NoEcho Number's text, which equals its bare Ref.
    const padSlotParam = new cdk.CfnParameter(this, 'PadSlot', { type: 'String', default: '0' });
    const secretSelected = new cdk.CfnCondition(this, 'SecretSelected', {
      expression: cdk.Fn.conditionEquals(
        cdk.Fn.select(cdk.Token.asNumber(padSlotParam.valueAsString), [
          secretPadParam.valueAsString,
          'x',
        ]),
        secretPadParam.valueAsString
      ),
    });
    const secretSelectedMarker = new ssm.CfnParameter(this, 'SecretSelectedMarker', {
      name: `/cdkd-integ/${this.stackName}/SecretSelected`,
      type: 'String',
      value: 'selected',
    });
    secretSelectedMarker.cfnOptions.condition = secretSelected;

    // Create a basic bucket (always created)
    const basicBucket = new s3.Bucket(this, 'BasicBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    // CloudFormation refuses both inside Conditions ("Fn::If cannot be preprocessed", "Cannot
    // reference resources in the Conditions block"), so cdkd must refuse the deploy too.
    if (process.env.CDKD_TEST_REFUSED_CONDITIONS === 'true') {
      const refusedArms: Array<[string, cdk.ICfnConditionExpression]> = [
        [
          'UseBig',
          cdk.Fn.conditionEquals(cdk.Fn.conditionIf(isProduction.logicalId, 'big', 'small'), 'small'),
        ],
        ['ReadsBucket', cdk.Fn.conditionEquals(basicBucket.bucketName, 'x')],
      ];
      for (const [name, expression] of refusedArms) {
        const condition = new cdk.CfnCondition(this, name, { expression });
        const marker = new ssm.CfnParameter(this, `${name}Marker`, {
          name: `/cdkd-integ/${this.stackName}/${name}`,
          type: 'String',
          value: name,
        });
        marker.cfnOptions.condition = condition;
      }
    }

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
