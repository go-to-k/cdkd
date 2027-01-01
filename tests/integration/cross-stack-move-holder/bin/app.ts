#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CrossStackMoveBaseStack, CrossStackMoveHolderStack } from '../lib/cross-stack-move-holder-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
const base = new CrossStackMoveBaseStack(app, 'CdkdCrossMoveBaseExample', { env });
new CrossStackMoveHolderStack(app, 'CdkdCrossMoveOneExample', { env, base, place: 'One' });
new CrossStackMoveHolderStack(app, 'CdkdCrossMoveTwoExample', { env, base, place: 'Two' });
