import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * FailingQueue must depend on every other resource so they complete first and the journal records
 * them.
 */
export class RollbackCommandStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-command');

    const markerValue = process.env.MARKER_VALUE ?? 'v1';

    const marker = new ssm.StringParameter(this, 'Marker', {
      parameterName: `${this.stackName}-marker`,
      stringValue: markerValue,
      description: 'UPDATE-revert target for the cdkd rollback integ',
    });

    const deps: Construct[] = [marker];

    const replaceSuffix = process.env.REPLACE_SUFFIX ?? 'a';
    const replaceParam = new ssm.StringParameter(this, 'ReplaceParam', {
      parameterName: `${this.stackName}-replace-${replaceSuffix}`,
      stringValue: 'replace-target',
      description: 'reverse-replacement rollback target for the cdkd rollback integ',
    });
    deps.push(replaceParam);

    // Depends on Marker so the Marker update completes before this one fails.
    const revertQueue = new sqs.CfnQueue(this, 'RevertQueue', {
      queueName: `${this.stackName}-revert-queue`,
      messageRetentionPeriod: process.env.INJECT_UPDATE_FAIL === 'true' ? 9999999 : 3600,
    });
    revertQueue.node.addDependency(marker);
    deps.push(revertQueue);

    if (process.env.WITH_EXTRA === 'true') {
      const extra = new ssm.StringParameter(this, 'Extra', {
        parameterName: `${this.stackName}-extra`,
        stringValue: 'created-in-v2',
        description: 'CREATE-rollback target for the cdkd rollback integ',
      });
      deps.push(extra);
    }

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      for (const d of deps) failing.node.addDependency(d);
    }

    if (process.env.INJECT_ORPHAN_CREATE === 'true') {
      // L1 because the L2 `Stream` refuses 9000 hours at synth (AWS maximum is 8760).
      const fixForward = process.env.ORPHAN_FIX_FORWARD === 'true';
      const orphanStream = new kinesis.CfnStream(this, 'OrphanStream', {
        name: `${this.stackName}-orphan-stream${fixForward ? '-b' : ''}`,
        shardCount: 1,
        retentionPeriodHours: fixForward ? 24 : 9000,
      });
      if (process.env.ORPHAN_RETAIN === 'true') {
        orphanStream.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      }
    }

    if (process.env.WITH_REPLACE_STREAM === 'true') {
      const replaceStream = new kinesis.CfnStream(this, 'ReplaceStream', {
        name: `${this.stackName}-replace-stream-${process.env.REPLACE_STREAM_SUFFIX ?? 'a'}`,
        shardCount: 1,
        retentionPeriodHours: process.env.REPLACE_STREAM_FAIL === 'true' ? 9000 : 24,
      });
      // Explicit `DeletionPolicy: Delete`, which the journal must carry.
      replaceStream.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    if (process.env.WITH_SKIP_PAIR === 'true') {
      // DESTROY because s3.Bucket defaults to RETAIN; no autoDeleteObjects, so deleting the
      // non-empty bucket fails.
      const skipBucket = new s3.Bucket(this, 'SkipBucket', {
        bucketName: `${this.stackName.toLowerCase()}-skip-${this.account}-${this.region}`,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const doomed = new ssm.StringParameter(this, 'SkipDoomed', {
        parameterName: `${this.stackName}-skip-doomed`,
        stringValue: 'deleted-then-unrecoverable',
        description: 'completed-DELETE (unrecoverable) target for the cdkd rollback integ',
      });
      // Makes SkipDoomed delete first, before SkipBucket's delete fails.
      doomed.node.addDependency(skipBucket);
    }

    new cdk.CfnOutput(this, 'MarkerName', { value: marker.parameterName });
  }
}

export class RollbackInitialStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-command');

    const marker = new ssm.StringParameter(this, 'InitMarker', {
      parameterName: `${this.stackName}-marker`,
      stringValue: 'initial',
      description: 'initialDeploy-path target for the cdkd rollback integ',
    });

    // The name must match the Example stack's orphan stream, which `cdkd import` adopts into this
    // stack.
    if (process.env.ADOPT_ORPHAN_STREAM === 'true') {
      new kinesis.CfnStream(this, 'AdoptedStream', {
        name: 'CdkdRollbackCommandExample-orphan-stream',
        shardCount: 1,
      });
    }

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(marker);
    }
  }
}
