#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConsumerStack, ProducerStack } from '../lib/export-stale-import-stack.ts';

const app = new cdk.App({ analyticsReporting: false });
const generation = process.env['CDKD_TEST_GENERATION'] ?? 'v1';

for (const name of ['Exported', 'Orphaned', 'Other']) {
  new ProducerStack(app, `CdkdStaleImport${name}`, {
    topicName: `cdkd-stale-import-${name.toLowerCase()}-${name === 'Other' ? 'v1' : generation}`,
    exportName: `CdkdStaleImport${name}Topic`,
    // The v2 templates go to `aws cloudformation deploy` as they are.
    synthesizer: new cdk.DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
  });
}
new ConsumerStack(app, 'CdkdStaleImportConsumer');
