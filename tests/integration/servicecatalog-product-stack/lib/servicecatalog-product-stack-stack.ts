import * as cdk from 'aws-cdk-lib';
import * as servicecatalog from 'aws-cdk-lib/aws-servicecatalog';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** The product's template: one SQS queue, never deployed by this stack. */
class QueueProduct extends servicecatalog.ProductStack {
  constructor(scope: Construct, id: string, retentionSeconds: number) {
    super(scope, id);
    new sqs.CfnQueue(this, 'Queue', { messageRetentionPeriod: retentionSeconds });
  }
}

/**
 * A Service Catalog product built from a `ProductStack` (issue #8027).
 *
 * aws-cdk-lib writes the product's template as a `<id>.product.template.json`
 * FILE ASSET, and Service Catalog reads it from S3 through
 * `ProvisioningArtifactParameters[].Info.LoadTemplateFromURL`. cdkd used to
 * treat every `.template.json` asset as a template it deploys itself and never
 * uploaded it, so the product's create failed with "Invalid templateBody".
 *
 * `CDKD_TEST_UPDATE=true` adds a second version (`v2`) from a second
 * ProductStack, whose template is a NEW asset published on the update.
 *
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
    // #8310: omit both request options when adding the second version.
    if (!update) {
      cfnProduct.addPropertyOverride('AcceptLanguage', 'jp');
      cfnProduct.addPropertyOverride('ReplaceProvisioningArtifacts', true);
    }

    portfolio.addProduct(product);

    new cdk.CfnOutput(this, 'ProductId', { value: product.productId });
    new cdk.CfnOutput(this, 'PortfolioId', { value: portfolio.portfolioId });
  }
}
