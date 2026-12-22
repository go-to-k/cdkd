import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import {
  CONDITIONAL_EXPORT_NAME,
  EXPORT_NAME,
  PARAMETER_NAME,
  PROMO_BLOCKED_PARAMETER_NAME,
  PROMO_PARAMETER_NAME,
  PROMO_QUEUE_ARN_EXPORT_NAME,
  QUEUE_URL_EXPORT_NAME,
  REEXPORT_NAME,
  SECRET_NAME,
  SECRET_QUEUE_FIELD,
  TAKEN_CONDITIONAL_EXPORT_NAME,
} from './shared.ts';

export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const importedSecret = cdk.Fn.importValue(EXPORT_NAME);

    new ssm.StringParameter(this, 'ImportedSecretParam', {
      parameterName: PARAMETER_NAME,
      stringValue: importedSecret,
      // These imports sit in Description so no new resource record shifts verify.sh's step counts.
      description: cdk.Fn.join('', [
        'Imported from the producer via Fn::ImportValue (issue 1934). Conditional ' +
          'export (issue 2150) resolved to: ',
        cdk.Fn.importValue(CONDITIONAL_EXPORT_NAME),
        ' Taken conditional export (issue 2163) resolved to: ',
        cdk.Fn.importValue(TAKEN_CONDITIONAL_EXPORT_NAME),
      ]),
    });

    // The policy document spells the secret reference literally on purpose: it puts the queue name
    // in its secrets bag.
    const policy = new sqs.CfnQueuePolicy(this, 'ImportedQueuePolicy', {
      queues: [cdk.Fn.importValue(QUEUE_URL_EXPORT_NAME)],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'CdkdIntegImportedQueue',
            Effect: 'Allow',
            Principal: { AWS: cdk.Stack.of(this).account },
            Action: 'sqs:SendMessage',
            Resource: cdk.Fn.join('', [
              'arn:',
              cdk.Aws.PARTITION,
              ':sqs:',
              cdk.Aws.REGION,
              ':',
              cdk.Aws.ACCOUNT_ID,
              ':',
              cdk.SecretValue.secretsManager(SECRET_NAME, {
                jsonField: SECRET_QUEUE_FIELD,
              }).unsafeUnwrap(),
            ]),
          },
        ],
      },
    });
    policy.overrideLogicalId('ImportedQueuePolicy');

    // Gated on CSSI_PROMO=true, run after every scrub step, so their record counts do not move.
    if (process.env.CSSI_PROMO === 'true') {
      const promoReader = new ssm.CfnParameter(this, 'PromoImportReader', {
        name:
          process.env.CSSI_PROMO_BLOCK === 'true'
            ? PROMO_BLOCKED_PARAMETER_NAME
            : PROMO_PARAMETER_NAME,
        type: 'String',
        value: cdk.Fn.importValue(PROMO_QUEUE_ARN_EXPORT_NAME),
        description:
          process.env.CSSI_PROMO_EDIT === 'true'
            ? 'cdkd integ: promo import reader edited'
            : process.env.CSSI_PROMO_SETTLE === 'true'
              ? 'cdkd integ: promo import reader settled'
              : 'cdkd integ: promo import reader initial',
      });
      promoReader.overrideLogicalId('PromoImportReader');
    }

    new cdk.CfnOutput(this, 'ReexportedSecretOutput', {
      value: importedSecret,
      exportName: REEXPORT_NAME,
      description:
        'Re-exports the imported secret so a third stack can import it one hop ' +
        'further away. The middle link of the issue 2146 chain.',
    });
  }
}
