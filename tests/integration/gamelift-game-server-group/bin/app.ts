#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { GameLiftGameServerGroupStack } from '../lib/gamelift-game-server-group-stack.ts';

const app = new cdk.App();
// CDKD_INTEG_STACK_NAME lets a one-off live check deploy the same app under
// another stack name; verify.sh always uses the default.
new GameLiftGameServerGroupStack(app, process.env.CDKD_INTEG_STACK_NAME ?? 'CdkdGameLiftGsgExample', {
  description: 'cdkd GameLift FleetIQ game server group integ (#7549)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
