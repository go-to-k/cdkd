import * as cdk from 'aws-cdk-lib';
import * as servicecatalog from 'aws-cdk-lib/aws-servicecatalog';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

class QueueProduct extends servicecatalog.ProductStack {
  constructor(scope: Construct, id: string, retentionSeconds: number) {
    super(scope, id);
    new sqs.CfnQueue(this, 'Queue', { messageRetentionPeriod: retentionSeconds });
  }
}

/**
 * covers: AWS::ServiceCatalog::Portfolio
 * covers: AWS::ServiceCatalog::CloudFormationProduct
 * covers: AWS::ServiceCatalog::PortfolioProductAssociation
 * covers: AWS::ServiceCatalog::ServiceAction
 * covers: AWS::ServiceCatalog::ServiceActionAssociation
 */
export class ServicecatalogProductStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const portfolio = new servicecatalog.Portfolio(this, 'Portfolio', {
      displayName: `${this.stackName}-pf${update ? '2' : ''}`,
      providerName: 'cdkd-integ',
    });
    const cfnPortfolio = portfolio.node.defaultChild as cdk.CfnResource;
    cfnPortfolio.overrideLogicalId('Portfolio');
    // An attribute the in-place audit has not settled.
    new ssm.CfnParameter(this, 'NameReader', {
      type: 'String',
      value: cfnPortfolio.getAtt('PortfolioName').toString(),
    }).overrideLogicalId('NameReader');

    const versions: servicecatalog.CloudFormationProductVersion[] = [
      {
        productVersionName: process.env.CDKD_TEST_FIRST_VERSION ?? 'v1',
        cloudFormationTemplate: servicecatalog.CloudFormationTemplate.fromProductStack(
          new QueueProduct(this, 'QueueProductV1', 3600)
        ),
      },
    ];
    if (update) {
      versions.push({
        productVersionName: 'v2',
        cloudFormationTemplate: servicecatalog.CloudFormationTemplate.fromProductStack(
          new QueueProduct(this, 'QueueProductV2', 7200)
        ),
      });
    }

    const product = new servicecatalog.CloudFormationProduct(this, 'Product', {
      productName: `${this.stackName}-prod`,
      owner: 'cdkd-integ',
      productVersions: versions,
    });
    const cfnProduct = product.node.defaultChild as cdk.CfnResource;
    cfnProduct.overrideLogicalId('Product');
    // The update must omit both request options.
    if (!update) {
      cfnProduct.addPropertyOverride('AcceptLanguage', 'jp');
      cfnProduct.addPropertyOverride('ReplaceProvisioningArtifacts', true);
    }

    portfolio.addProduct(product);

    const artifactIds = cfnProduct.getAtt('ProvisioningArtifactIds').toString();
    const reader = new ssm.CfnParameter(this, 'ArtifactReader', {
      type: 'String',
      value: artifactIds,
    });
    reader.overrideLogicalId('ArtifactReader');
    const action = new servicecatalog.CfnServiceAction(this, 'Action', {
      name: `${this.stackName}-action`,
      definitionType: 'SSM_AUTOMATION',
      definition: [
        { key: 'Name', value: 'AWS-RestartEC2Instance' },
        { key: 'Version', value: '1' },
        { key: 'Parameters', value: '[{"Name":"InstanceId","Type":"TARGET"}]' },
      ],
    });
    // Create-only on the artifact. Gone once the product has two, whose order AWS picks.
    if (!update) {
      new servicecatalog.CfnServiceActionAssociation(this, 'ActionAssociation', {
        productId: product.productId,
        provisioningArtifactId: cdk.Fn.select(0, cdk.Fn.split('|', artifactIds)),
        serviceActionId: action.ref,
      });
    }

    new cdk.CfnOutput(this, 'ProductId', { value: product.productId });
    new cdk.CfnOutput(this, 'PortfolioId', { value: portfolio.portfolioId });
  }
}
