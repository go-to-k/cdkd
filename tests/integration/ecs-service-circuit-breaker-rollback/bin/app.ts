#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { EcsServiceCircuitBreakerRollbackStack } from '../lib/ecs-service-circuit-breaker-rollback-stack.ts';

const app = new cdk.App();
new EcsServiceCircuitBreakerRollbackStack(app, 'CdkdEcsCircuitBreakerRollbackExample', {
  description: 'cdkd ECS Service rollback over an added deployment circuit breaker integ probe (issue #7278)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
