#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GameLiftRealtimeFleetPortsStack } from '../lib/gamelift-realtime-fleet-ports-stack.ts';

const app = new cdk.App();
new GameLiftRealtimeFleetPortsStack(app, 'CdkdGameLiftFleetPortsExample', {
  description: 'cdkd GameLift Realtime fleet ports integ (#9006)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
