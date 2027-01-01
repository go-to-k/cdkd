import * as cdk from 'aws-cdk-lib';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import type { Construct } from 'constructs';

/**
 * CDK creates the merged API's execution role in the same deploy as the associations, and AppSync
 * assumes it at once to merge. A refusal comes back as "did not stabilize", with no reason.
 *
 * covers: AWS::AppSync::SourceApiAssociation
 */
export class AppsyncMergedApiStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const source = (name: string, field: string, file: string): appsync.GraphqlApi => {
      const api = new appsync.GraphqlApi(this, name, {
        name: `${this.stackName}-${name}`,
        definition: appsync.Definition.fromFile(`lib/${file}.graphql`),
      });
      api.addNoneDataSource('None').createResolver(`${name}Resolver`, {
        typeName: 'Query',
        fieldName: field,
        requestMappingTemplate: appsync.MappingTemplate.fromString(
          '{"version":"2018-05-29","payload":{}}'
        ),
        responseMappingTemplate: appsync.MappingTemplate.fromString(`$util.toJson("${field}-ok")`),
      });
      return api;
    };
    const merged = new appsync.GraphqlApi(this, 'Merged', {
      name: `${this.stackName}-Merged`,
      definition: appsync.Definition.fromSourceApis({
        sourceApis: [
          {
            sourceApi: source('Books', 'book', update ? 'books-v2' : 'books'),
            mergeType: appsync.MergeType.AUTO_MERGE,
            description: update ? 'books two' : 'books',
          },
          {
            sourceApi: source('Authors', 'author', 'authors'),
            mergeType: appsync.MergeType.AUTO_MERGE,
          },
        ],
      }),
    });
    new cdk.CfnOutput(this, 'MergedApiId', { value: merged.apiId });
  }
}
