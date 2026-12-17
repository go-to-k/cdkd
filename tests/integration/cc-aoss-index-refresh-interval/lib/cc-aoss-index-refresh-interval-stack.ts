import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as aoss from 'aws-cdk-lib/aws-opensearchserverless';

/** The collection's name, shared with verify.sh's sweep. */
export const COLLECTION = 'cdkd-aoss-8485';

/**
 * go-to-k/cdkd#8485: an OpenSearch Serverless index declaring
 * `Settings.Index.RefreshInterval`, a write-only member. Re-sending the
 * unchanged `Settings` on every Cloud Control update was refused ("Update to
 * setting [index.refresh_interval] is not supported"), so every update of such
 * an index failed. `CDKD_TEST_UPDATE=true` adds a mapping field, the only
 * other in-place change an index takes.
 *
 * The data access policy grants the deploying principal
 * (`CDKD_TEST_PRINCIPAL`, set by verify.sh): the index handler calls the
 * collection's API with the caller's credentials.
 *
 * covers: AWS::OpenSearchServerless::Index
 * covers: AWS::OpenSearchServerless::Collection
 * covers: AWS::OpenSearchServerless::SecurityPolicy
 * covers: AWS::OpenSearchServerless::AccessPolicy
 */
export class CcAossIndexRefreshIntervalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updated = process.env.CDKD_TEST_UPDATE === 'true';
    const principal = process.env.CDKD_TEST_PRINCIPAL ?? `arn:aws:iam::${this.account}:root`;

    const encryption = new aoss.CfnSecurityPolicy(this, 'Encryption', {
      name: `${COLLECTION}-enc`,
      type: 'encryption',
      policy: JSON.stringify({
        Rules: [{ ResourceType: 'collection', Resource: [`collection/${COLLECTION}`] }],
        AWSOwnedKey: true,
      }),
    });
    const network = new aoss.CfnSecurityPolicy(this, 'Network', {
      name: `${COLLECTION}-net`,
      type: 'network',
      policy: JSON.stringify([
        {
          Rules: [{ ResourceType: 'collection', Resource: [`collection/${COLLECTION}`] }],
          AllowFromPublic: true,
        },
      ]),
    });
    const access = new aoss.CfnAccessPolicy(this, 'Access', {
      name: `${COLLECTION}-data`,
      type: 'data',
      policy: JSON.stringify([
        {
          Rules: [
            { ResourceType: 'index', Resource: [`index/${COLLECTION}/*`], Permission: ['aoss:*'] },
            { ResourceType: 'collection', Resource: [`collection/${COLLECTION}`], Permission: ['aoss:*'] },
          ],
          Principal: [principal],
        },
      ]),
    });
    const collection = new aoss.CfnCollection(this, 'Collection', {
      name: COLLECTION,
      type: 'SEARCH',
      standbyReplicas: 'DISABLED',
    });
    collection.addDependency(encryption);
    collection.addDependency(network);

    const properties: Record<string, unknown> = { f1: { Type: 'text' } };
    if (updated) properties['f2'] = { Type: 'keyword' };
    const index = new cdk.CfnResource(this, 'Index', {
      type: 'AWS::OpenSearchServerless::Index',
      properties: {
        CollectionEndpoint: collection.attrCollectionEndpoint,
        IndexName: 'i8485',
        Settings: { Index: { RefreshInterval: '10s' } },
        Mappings: { Properties: properties },
      },
    });
    index.addDependency(access);
  }
}
