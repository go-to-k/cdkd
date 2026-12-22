#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LocalRunTaskCdkdAssetsStack } from '../lib/local-run-task-cdkd-assets-stack.ts';

const app = new cdk.App();

// The custom bootstrap qualifier is deliberate: it tests asset image URIs other than the default
// `hnb659fds`.
new LocalRunTaskCdkdAssetsStack(app, 'CdkdLocalRunTaskCdkdAssetsFixture', {
  description:
    'Fixture for cdkd local run-task custom-qualifier container-assets classification (#1002 PR 3)',
  synthesizer: new cdk.DefaultStackSynthesizer({ qualifier: 'myqual99' }),
});
