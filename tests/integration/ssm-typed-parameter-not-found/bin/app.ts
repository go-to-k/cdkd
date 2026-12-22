#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  SsmTypedParameterNotFoundStack,
  SsmTypedParameterWriterStack,
} from '../lib/ssm-typed-parameter-not-found-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
const reader = new SsmTypedParameterNotFoundStack(app, 'CdkdSsmTypedParameterNotFoundExample', {
  description: 'cdkd deploy naming a missing SSM-typed template parameter integ probe (issue #6380)',
  env,
});
const writer = process.env.CDKD_TEST_WRITER;
if (writer === 'parameter' || writer === 'custom') {
  reader.addDependency(new SsmTypedParameterWriterStack(app, 'CdkdSsmTypedParameterNotFoundWriter', { env, writer }));
}
