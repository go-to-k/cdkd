#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FirstDeployStack, UpdateOrderStack } from '../lib/rollback-failed-update-order-stack.ts';

const app = new cdk.App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION };
new UpdateOrderStack(app, 'CdkdRollbackFailedUpdateOrder', { env });
new FirstDeployStack(app, 'CdkdRollbackFirstServiceDeploy', { env });
