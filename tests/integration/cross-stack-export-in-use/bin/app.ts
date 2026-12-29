#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  ConsumerStack,
  CrConsumerStack,
  CrProducerStack,
  EmbraceConsumerStack,
  EmbraceProducerStack,
  LateConsumerStack,
  LateProducerStack,
  NamedExportProducerStack,
  NamedImportConsumerStack,
  NestedProducerConsumerStack,
  NestedProducerStack,
  ProducerStack,
} from '../lib/stacks.ts';

const app = new cdk.App();
const env = { region: process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1' };
// CDKD_TEST_UPDATE=true is phase 2: the producer's queue is renamed (a
// replacement, so its exported ARN and URL change) and the embrace pair drops
// both the consumer's reference and the producer's bucket.
const updated = process.env.CDKD_TEST_UPDATE === 'true';

const producer = new ProducerStack(app, 'CdkdExportInUseProd', { env, updated });
new ConsumerStack(app, 'CdkdExportInUseCons', {
  env,
  queue: producer.queue,
  valueParam: producer.valueParam,
});

const embraceProducer = new EmbraceProducerStack(app, 'CdkdExportInUseEmbraceProd', { env, updated });
new EmbraceConsumerStack(app, 'CdkdExportInUseEmbraceCons', {
  env,
  bucketName: embraceProducer.bucket?.bucketName,
});

// go-to-k/cdkd#6865: the consumer imports by name, so the producer deploys
// alone; `addDependency` keeps `--all`'s order.
const crProducer = new CrProducerStack(app, 'CdkdExportInUseCrProd', { env });
new CrConsumerStack(app, 'CdkdExportInUseCrCons', { env }).addDependency(crProducer);

const lateProducer = new LateProducerStack(app, 'CdkdExportInUseLateProd', { env, updated });
new LateConsumerStack(app, 'CdkdExportInUseLateCons', { env }).addDependency(lateProducer);

// go-to-k/cdkd#9250: no addDependency. The first pair's names are both statically readable
// (Fn::Sub over AWS::StackName, a literal), so cdkd orders the consumer after the producer. The
// second pair's import goes through Fn::Select / Fn::Split, which only the deploy resolves.
new NamedExportProducerStack(app, 'CdkdExportInUseSubProd', {
  env,
  queuePrefix: 'cdkd-integ-export-in-use-sub',
  renamed: updated,
});
new NamedImportConsumerStack(app, 'CdkdExportInUseSubCons', {
  env,
  parameterName: '/cdkd-integ/export-in-use/sub-arn',
  importName: 'CdkdExportInUseSubProd-QueueArn',
});
new NamedExportProducerStack(app, 'CdkdExportInUseUnordProd', {
  env,
  queuePrefix: 'cdkd-integ-export-in-use-unord',
  renamed: process.env.CDKD_TEST_UNORDERED_RENAME === 'true',
});
new NamedImportConsumerStack(app, 'CdkdExportInUseUnordCons', {
  env,
  parameterName: '/cdkd-integ/export-in-use/unord-arn',
  importName: cdk.Token.asString({
    'Fn::Select': [0, { 'Fn::Split': [',', 'CdkdExportInUseUnordProd-QueueArn,unused'] }],
  }),
});

// go-to-k/cdkd#9690: an export that reads a nested stack's output.
const nestedProducer = new NestedProducerStack(app, 'CdkdExportInUseNestProd', {
  env,
  visibility: Number(process.env.CDKD_TEST_NESTED_VISIBILITY ?? '30'),
  renamed: updated,
});
new NestedProducerConsumerStack(app, 'CdkdExportInUseNestCons', {
  env,
  exportName: 'CdkdExportInUseNestProd-Url',
}).addDependency(nestedProducer);
