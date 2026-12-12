import * as cdk from 'aws-cdk-lib';
import * as servicecatalog from 'aws-cdk-lib/aws-servicecatalog';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/** The product's template: one SNS topic named by parameter P1. */
class TopicProduct extends servicecatalog.ProductStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);
    const p1 = new cdk.CfnParameter(this, 'P1', { type: 'String', default: 'd1' });
    new sns.CfnTopic(this, 'Topic', { displayName: p1.valueAsString });
  }
}

type Tag = { key: string; value: string };

/**
 * Tags changes on Service Catalog provisioned products (issue #8180).
 *
 * Cloud Control's update handler for
 * `AWS::ServiceCatalog::CloudFormationProvisionedProduct` never sends a tag
 * removal, and a tag change Service Catalog refuses was kept silently while
 * the record claimed the new tags. It does apply a change under the ALLOWED
 * constraint (PpAllowed below is a regression check). cdkd now sends
 * `UpdateProvisionedProduct` with the declared tags after the update, as
 * CloudFormation does.
 *
 * Two products from the same template, one portfolio:
 * - `PpAllowed` launches the product with a `RESOURCE_UPDATE` constraint
 *   (`TagUpdateOnProvisionedProduct: ALLOWED`), so a tag change applies.
 * - `PpPlain` launches the product without one. Service Catalog refuses a tag
 *   change there ("Tag updates not permitted"); CloudFormation then leaves the
 *   tags as they were, and so does cdkd, with a warning.
 *
 * `CDKD_TEST_PHASE`: unset = tags k1=v1 on both; `change` = Allowed k1=v2 +
 * k2=v2, Plain k1=v2; `remove` = no Tags on either.
 * `CDKD_INTEG_PRINCIPAL_ARN` (set by verify.sh): the IAM principal allowed to
 * launch the products (the deploying identity).
 *
 * covers: AWS::ServiceCatalog::CloudFormationProvisionedProduct
 * covers: AWS::ServiceCatalog::ResourceUpdateConstraint
 * covers: AWS::ServiceCatalog::PortfolioPrincipalAssociation
 */
export class ServicecatalogProvisionedProductTagsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const principal = process.env.CDKD_INTEG_PRINCIPAL_ARN;
    if (principal === undefined || principal === '') {
      throw new Error('CDKD_INTEG_PRINCIPAL_ARN must name the deploying IAM user or role');
    }
    const phase = process.env.CDKD_TEST_PHASE ?? '';

    const portfolio = new servicecatalog.CfnPortfolio(this, 'Portfolio', {
      displayName: `${this.stackName}-pf`,
      providerName: 'cdkd-integ',
    });
    const access = new servicecatalog.CfnPortfolioPrincipalAssociation(this, 'Access', {
      portfolioId: portfolio.ref,
      principalArn: principal,
      principalType: 'IAM',
    });

    const product = (name: string): cdk.CfnResource => {
      const l2 = new servicecatalog.CloudFormationProduct(this, `Product${name}`, {
        productName: `${this.stackName}-${name.toLowerCase()}`,
        owner: 'cdkd-integ',
        productVersions: [
          {
            productVersionName: 'v1',
            cloudFormationTemplate: servicecatalog.CloudFormationTemplate.fromProductStack(
              new TopicProduct(this, `TopicProduct${name}`)
            ),
          },
        ],
      });
      const cfn = l2.node.defaultChild as cdk.CfnResource;
      cfn.overrideLogicalId(`Product${name}`);
      return cfn;
    };
    const productAllowed = product('Allowed');
    const productPlain = product('Plain');

    const associate = (name: string, p: cdk.CfnResource) =>
      new servicecatalog.CfnPortfolioProductAssociation(this, `Assoc${name}`, {
        portfolioId: portfolio.ref,
        productId: p.ref,
      });
    const assocAllowed = associate('Allowed', productAllowed);
    const assocPlain = associate('Plain', productPlain);

    const allowTags = new servicecatalog.CfnResourceUpdateConstraint(this, 'AllowTagUpdates', {
      portfolioId: portfolio.ref,
      productId: productAllowed.ref,
      tagUpdateOnProvisionedProduct: 'ALLOWED',
    });
    allowTags.addDependency(assocAllowed);

    const tags: Record<string, { allowed: Tag[] | undefined; plain: Tag[] | undefined }> = {
      '': {
        allowed: [{ key: 'k1', value: 'v1' }],
        plain: [{ key: 'k1', value: 'v1' }],
      },
      change: {
        allowed: [
          { key: 'k1', value: 'v2' },
          { key: 'k2', value: 'v2' },
        ],
        plain: [{ key: 'k1', value: 'v2' }],
      },
      remove: { allowed: undefined, plain: undefined },
    };
    const phaseTags = tags[phase];
    if (phaseTags === undefined) throw new Error(`unknown CDKD_TEST_PHASE '${phase}'`);

    const provision = (name: string, p: cdk.CfnResource, t: Tag[] | undefined) => {
      const pp = new servicecatalog.CfnCloudFormationProvisionedProduct(this, `Pp${name}`, {
        provisionedProductName: `${this.stackName}-pp-${name.toLowerCase()}`,
        productId: p.ref,
        provisioningArtifactName: 'v1',
        provisioningParameters: [{ key: 'P1', value: 'x1' }],
        ...(t === undefined ? {} : { tags: t }),
      });
      pp.addDependency(access);
      return pp;
    };
    const ppAllowed = provision('Allowed', productAllowed, phaseTags.allowed);
    ppAllowed.addDependency(assocAllowed);
    ppAllowed.addDependency(allowTags);
    const ppPlain = provision('Plain', productPlain, phaseTags.plain);
    ppPlain.addDependency(assocPlain);

    new cdk.CfnOutput(this, 'PpAllowedId', { value: ppAllowed.attrProvisionedProductId });
    new cdk.CfnOutput(this, 'PpPlainId', { value: ppPlain.attrProvisionedProductId });
  }
}
