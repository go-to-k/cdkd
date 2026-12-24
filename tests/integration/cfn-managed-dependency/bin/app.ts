#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  FixedNameProducer,
  FixedNameConsumer,
  QueueProducer,
  QueueConsumer,
} from '../lib/stacks.ts';

const app = new cdk.App();
// No bootstrap-version rule: verify.sh gives two of these templates to CloudFormation directly.
const props: cdk.StackProps = {
  synthesizer: new cdk.DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
};
const rev = (app.node.tryGetContext('rev') as string | undefined) ?? '1';
const literal = app.node.tryGetContext('literal') as string | undefined;

const shared = new QueueProducer(app, 'CdkdCfnDepShared', { ...props, exportName: 'CdkdCfnDepSharedQueue', rev });
const consumer = new QueueConsumer(app, 'CdkdCfnDepApp', {
  ...props,
  // `-c literal=<arn>` takes the value out of the import, to free the copy for its destroy.
  value: literal ?? cdk.Fn.importValue('CdkdCfnDepSharedQueue'),
  parameterName: '/cdkd/cfn-managed-dependency/shared-queue',
});
// Declared too, as the CDK does for a value of another stack: a destroy without -e follows it.
consumer.addDependency(shared);

new FixedNameProducer(app, 'CdkdCfnDepNamed', props);
new FixedNameConsumer(app, 'CdkdCfnDepNamedApp', props);
