#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LocalInvokeAwsEmulatorMixedCfnStack } from '../lib/local-invoke-aws-emulator-mixed-cfn-stack.ts';

const app = new cdk.App();

new LocalInvokeAwsEmulatorMixedCfnStack(app, 'CdkdLocalEmuMixedCfnFixture', {
  description: 'Fixture stack for cdkd local mixed mode across cdk and cdkd deploys (go-to-k/cdkd#8374)',
});
