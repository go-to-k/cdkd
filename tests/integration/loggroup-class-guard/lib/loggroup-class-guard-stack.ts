import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';

// cdkd LogGroupClass replacement integ probe.
//
// Modes (CDKD_TEST_UPDATE, comma-separated). Every combination listed below is
// one that verify.sh actually passes, and nothing else is accepted — an alias
// no phase drives would be an untested arm:
//   <unset>            LogGroupClass STANDARD, deletion protection OFF (P1).
//   true               LogGroupClass INFREQUENT_ACCESS (P2, P3). "true" is the
//                      spelling this fixture shipped with, kept so the mode
//                      list stays a superset of the original.
//   rename             STANDARD, unprotected, under a NEW LogGroupName (P2b).
//   true,ccremove      INFREQUENT_ACCESS, and the Cloud Control log group
//                      (`CcLg`) drops its INFREQUENT_ACCESS class (P3b, P3c,
//                      issue #8648). `ccremove` joins every later mode list,
//                      a property gate, so `CcLg` stays in the template.
//   true,protect,ccremove
//                      INFREQUENT_ACCESS + DeletionProtectionEnabled (P4).
//   protect,ccremove   STANDARD + DeletionProtectionEnabled (P5, P6, P7): a
//                      class change on a protected log group.
//   true,protect,rename,ccremove
//                      INFREQUENT_ACCESS + protection under a NEW LogGroupName
//                      (P5b). A name change is a create-only replacement, so
//                      the deploy engine's own stateful refusal answers it
//                      before the provider runs — issue #2610's site 9.
//
// No CloudWatch Logs API changes a log group's class. CloudFormation replaces
// the group on a class change, a removal from INFREQUENT_ACCESS included, and
// since issue #8648 the diff plans the same replacement, so the deploy
// engine's stateful refusal answers it (P2, P5) before any provider runs, and
// `--replace --force-stateful-recreation` replaces a named group. `CcLg`
// declares ResourcePolicyDocument, which the SDK provider leaves unwired, so it
// lives on the Cloud Control route: before #8648, removing its class reached
// AWS there and failed with "LogGroupClass is a Create-Only Property".
//
// On a log group whose recorded properties carry `DeletionProtectionEnabled`,
// the refusal says --force-stateful-recreation alone does not remove it
// (issue #2610): `cdkd deploy` has no `--remove-protection` flag, so AWS
// refuses the DeleteLogGroup. `protect` reaches that note; verify.sh also runs
// the documented out-of-band remedy.
//
// Both log groups are EXPLICITLY named rather than left to cdkd's generated
// `/cdkd/<logicalId>` name: `verify.sh`'s teardown has to be able to clear
// deletion protection and delete the group from a fixture-owned PREFIX even
// when the cdkd state record is gone (a crashed run leaves a PROTECTED log
// group, which nothing else in the account can be swept for safely — `/cdkd/`
// is shared with every other fixture).
export class LoggroupClassGuardStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '')
      .split(',')
      .map((m) => m.trim())
      .filter((m) => m.length > 0);

    const toInfrequentAccess = modes.includes('true');
    const deletionProtection = modes.includes('protect');
    const renamed = modes.includes('rename');

    const lg = new logs.LogGroup(this, 'ClassLg', {
      // Keep in sync with `LG_NAME` / `LG_RENAMED` in verify.sh; phase 1
      // asserts the first against state. Both sit under the swept prefix.
      logGroupName: renamed
        ? '/cdkd-integ/loggroup-class-guard/renamed'
        : '/cdkd-integ/loggroup-class-guard/class',
      retention: logs.RetentionDays.ONE_DAY,
      logGroupClass: toInfrequentAccess
        ? logs.LogGroupClass.INFREQUENT_ACCESS
        : logs.LogGroupClass.STANDARD,
      // Declared on BOTH polarities, never omitted: the guard reads the
      // RECORDED bag, and an ABSENT key and an explicit `false` are different
      // inputs to `isTruthyCfnBoolean`. Spelling the unprotected phases as an
      // explicit `false` is what makes them a real negative case for the
      // protected arm rather than a test of absence.
      deletionProtectionEnabled: deletionProtection,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Keep in sync with `LG_CC` in verify.sh (under the swept prefix).
    const ccName = '/cdkd-integ/loggroup-class-guard/cc';
    const cc = new logs.CfnLogGroup(this, 'CcLg', {
      logGroupName: ccName,
      retentionInDays: 1,
      logGroupClass: modes.includes('ccremove') ? undefined : 'INFREQUENT_ACCESS',
    });
    cc.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // The policy document itself (not {PolicyName, PolicyDocument}), scoped to
    // this group: the property the SDK provider leaves unwired (#1412).
    cc.addPropertyOverride('ResourcePolicyDocument', {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: this.account },
          Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          Resource: `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${ccName}`,
        },
      ],
    });

    new cdk.CfnOutput(this, 'LgName', { value: lg.logGroupName });
  }
}
