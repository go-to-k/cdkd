#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { MarkerStack } from '../lib/local-invoke-stage-stack.ts';

const app = new cdk.App();

// This second top-level stack keeps the app multi-stack, so no target can use single-stack
// auto-detection.
new MarkerStack(app, 'CdkdLocalInvokeStageTop', { marker: 'top' });

// `Api` is deliberately a string prefix of `ApiV2`, to exercise the `/` boundary.
const outer = new cdk.Stage(app, 'CdkdLocalInvokeStage');
const inner = new cdk.Stage(outer, 'Inner');
new MarkerStack(inner, 'Api', { marker: 'api' });
new MarkerStack(inner, 'ApiV2', { marker: 'api-v2' });

// Both Stages deliberately share one physical stackName, to test the ambiguous-target refusal.
for (const [stage, marker] of [
  ['CdkdLocalInvokeStageBeta', 'beta'],
  ['CdkdLocalInvokeStageProd', 'prod'],
] as const) {
  new MarkerStack(new cdk.Stage(app, stage), 'Api', {
    marker,
    stackName: 'CdkdLocalInvokeStageShared',
  });
}

// The Svc stacks deliberately reuse the ids `Handler` and `Api`, so their logical ids collide.
new MarkerStack(app, 'CdkdLocalInvokeStageSvcA', { marker: 'svc-a', httpApi: true });
new MarkerStack(app, 'CdkdLocalInvokeStageSvcB', { marker: 'svc-b', httpApi: true });
