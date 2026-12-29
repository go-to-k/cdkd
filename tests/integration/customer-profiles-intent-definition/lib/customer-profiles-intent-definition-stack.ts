import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as customerprofiles from 'aws-cdk-lib/aws-customerprofiles';

/**
 * An intent definition has a composite id and is told from a later one of the same id by its
 * `CreatedAt`. `CDKD_TEST_UPDATE=true` enables a second intent.
 *
 * covers: AWS::CustomerProfiles::Domain
 * covers: AWS::CustomerProfiles::IntentDefinition
 */
export class CustomerProfilesIntentDefinitionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const domain = new customerprofiles.CfnDomain(this, 'Domain', {
      domainName: 'cdkd-integ-intent-definition',
      defaultExpirationDays: 30,
    });
    domain.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const intents: object[] = [{ PriceSensitivityConfig: { Enabled: true } }];
    if (process.env.CDKD_TEST_UPDATE === 'true') {
      intents.push({ LastSearchIntentConfig: { Enabled: true } });
    }
    // `CfnResource`: the pinned aws-cdk-lib has no L1 for the type.
    const definition = new cdk.CfnResource(this, 'IntentDefinition', {
      type: 'AWS::CustomerProfiles::IntentDefinition',
      properties: { DomainName: domain.ref, IntentDomain: 'DEFAULT', Intents: intents },
    });
    definition.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
