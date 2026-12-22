#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { Elbv2SameNameReplacementStack } from '../lib/elbv2-same-name-replacement-stack.ts';

const app = new cdk.App();

// Keep this stack id to 19 characters or fewer: verify.sh appends 13 characters to it for the
// target group name, which ELBv2 caps at 32.
new Elbv2SameNameReplacementStack(app, 'CdkdElbv2SameName', {
  description:
    'Same-name replacement of a cdkd-named ELBv2 target group (issue #3208): changing the ' +
    'create-only Port must complete under `cdkd deploy --replace`, whose delete-first ' +
    'fallback only engages when ELBv2 DuplicateTargetGroupNameException is recognised as a ' +
    'name collision',
});
