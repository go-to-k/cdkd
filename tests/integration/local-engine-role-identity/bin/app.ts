#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  LocalEngineRoleIdentityAppStack,
  LocalEngineRoleIdentityRoleStack,
} from '../lib/local-engine-role-identity-stack.ts';

const app = new cdk.App();

// verify.sh synthesizes one part at a time: cdk-local's Function URL origin boot cannot resolve
// its function in a multi-stack app.
const part = app.node.tryGetContext('part');

if (part !== 'app') {
  new LocalEngineRoleIdentityRoleStack(app, 'CdkdLocalEngineRoleIdentityRole', {
    description:
      'Deployed half of the local-engine-role-identity integ: a no-permission role plus one SSM parameter',
  });
}

if (part !== 'role') {
  new LocalEngineRoleIdentityAppStack(app, 'CdkdLocalEngineRoleIdentityApp', {
    // A concrete env makes the ECS secret's ValueFrom a literal ARN; the emulator drops an
    // intrinsic one without --from-state.
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
    description:
      'Synth-only half of the local-engine-role-identity integ: one workload per engine command',
  });
}
