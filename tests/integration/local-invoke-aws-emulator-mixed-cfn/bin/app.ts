#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LocalInvokeAwsEmulatorMixedCfnStack } from '../lib/local-invoke-aws-emulator-mixed-cfn-stack.ts';
import { LocalRunTaskMixedProfileStack } from '../lib/local-run-task-mixed-profile-stack.ts';

const app = new cdk.App();

// verify.sh names each run's stack apart (CDKD_TEST_RUN_ID), so a run only
// ever deletes the stack it created.
const runId = process.env['CDKD_TEST_RUN_ID'];
new LocalInvokeAwsEmulatorMixedCfnStack(app, runId ? `CdkdLocalEmuMixedCfnFixture-${runId}` : 'CdkdLocalEmuMixedCfnFixture', {
  description: 'Fixture stack for cdkd local mixed mode across cdk and cdkd deploys (go-to-k/cdkd#8374)',
});
// Never deployed: `local run-task --profile` in mixed mode (go-to-k/cdkd#8420).
new LocalRunTaskMixedProfileStack(app, 'CdkdLocalEmuMixedRunTaskFixture');
