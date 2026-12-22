import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';

/**
 * The re-deploy must send the same PrefixList properties as the abandoned CREATE, or no takeover.
 * No tags or entries: the deny role grants only create and read.
 * covers: AWS::EC2::PrefixList, AWS::Scheduler::ScheduleGroup
 */
export class CcAbandonedCreateResumeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ec2.CfnPrefixList(this, 'PrefixList', {
      prefixListName: process.env.CCACR_F_NAME === 'true' ? 'cdkd-ccacr-f' : 'cdkd-ccacr',
      addressFamily: 'IPv4',
      maxEntries: 1,
    });

    if (process.env.CCACR_SECOND === 'true') {
      new ec2.CfnPrefixList(this, 'PrefixList2', {
        prefixListName: 'cdkd-ccacr-2',
        addressFamily: 'IPv4',
        maxEntries: 1,
      });
    }

    if (process.env.CCACR_SG === 'true') {
      new scheduler.CfnScheduleGroup(this, 'ScheduleGroup', { name: 'cdkd-ccacr-sg' });
    }
  }
}
