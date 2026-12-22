#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { StageAssetsStage } from '../lib/stage-assets-stage.ts';

const app = new cdk.App();

new StageAssetsStage(app, 'CdkdStageAssets', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
