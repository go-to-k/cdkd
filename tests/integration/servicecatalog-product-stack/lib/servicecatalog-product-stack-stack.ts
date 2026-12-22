import * as cdk from 'aws-cdk-lib';
import * as servicecatalog from 'aws-cdk-lib/aws-servicecatalog';
import * as sqs from 'aws-cdk-lib/aws-sqs';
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
 */
export class ServicecatalogProductStackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const portfolio = new servicecatalog.Portfolio(this, 'Portfolio', {
      displayName: `${this.stackName}-pf`,
      providerName: 'cdkd-integ',
    });
    (portfolio.node.defaultChild as cdk.CfnResource).overrideLogicalId('Portfolio');

    const versions: servicecatalog.CloudFormationProductVersion[] = [
      {
        productVersionName: 'v1',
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

    new cdk.CfnOutput(this, 'ProductId', { value: product.productId });
    new cdk.CfnOutput(this, 'PortfolioId', { value: portfolio.portfolioId });
  }
}
