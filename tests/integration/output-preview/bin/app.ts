#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { OutputPreviewStack, OutputPreviewConsumer } from '../lib/output-preview-stack.ts';

const app = new cdk.App({ analyticsReporting: false });
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
const producer = new OutputPreviewStack(app, 'CdkdOutputPreviewExample', {
  env,
  synthesizer: new cdk.BootstraplessSynthesizer(),
});
if (process.env.CDKD_TEST_UPDATE?.startsWith('reader-')) {
  const consumer = new OutputPreviewConsumer(app, 'CdkdOutputPreviewConsumerExample', producer, {
    env,
    synthesizer: new cdk.BootstraplessSynthesizer(),
  });
  consumer.addStackDependency(producer);
}
