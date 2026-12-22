import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/** covers: AWS::EC2::CapacityReservation */
export class CcCapacityReservationEndDateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = Number(process.env.CDKD_TEST_PHASE ?? '1');
    // verify.sh fixes one end date per run, so every phase must synthesize the same value.
    const endDate = process.env.CDKD_TEST_END_DATE ?? '2099-01-01T00:00:00Z';
    new cdk.CfnResource(this, 'Reservation', {
      type: 'AWS::EC2::CapacityReservation',
      properties: {
        InstanceType: 't3.micro',
        InstancePlatform: 'Linux/UNIX',
        AvailabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
        InstanceCount: 1,
        InstanceMatchCriteria: 'targeted',
        ...(phase < 2 ? { EndDateType: 'limited' } : {}),
        ...(phase < 3 ? { EndDate: endDate } : {}),
      },
    });
  }
}
