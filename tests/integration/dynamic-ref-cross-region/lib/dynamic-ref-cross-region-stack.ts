import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export interface DynamicRefCrossRegionStackProps extends cdk.StackProps {
  readonly sourceParameterName: string;
  /** CloudFormation cannot create a SecureString, so verify.sh creates it out of band. */
  readonly secureSourceParameterName: string;
  readonly mixedTypeSourceParameterName: string;
  readonly mixedTypeReversedSourceParameterName: string;
  readonly foreignParameterArn?: string;
}

export class DynamicRefCrossRegionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DynamicRefCrossRegionStackProps) {
    super(scope, id, props);

    new ssm.CfnParameter(this, 'EchoParameter', {
      type: 'String',
      name: `${this.stackName}-echo`,
      value: `{{resolve:ssm:${props.sourceParameterName}}}`,
      description:
        'Echoes the region-local value of the shared source parameter (cdkd issue #1933)',
    });

    const secureEcho = new ssm.CfnParameter(this, 'SecureEchoParameter', {
      type: 'String',
      name: `${this.stackName}-secure-echo`,
      value: `{{resolve:ssm:${props.secureSourceParameterName}}}`,
      description:
        'Echoes the region-local value of the shared SecureString source parameter (cdkd issue #1933)',
    });

    // Keep DependsOn (forces a cache hit) and the embedded form: a whole-token leaf is redacted
    // from the template even if the cache records nothing.
    const embeddedEcho = new ssm.CfnParameter(this, 'SecureEmbeddedEchoParameter', {
      type: 'String',
      name: `${this.stackName}-secure-embedded-echo`,
      value: `db={{resolve:ssm:${props.secureSourceParameterName}}};mode=test`,
      description:
        'Echoes the SecureString value EMBEDDED in a larger string, resolved on a cache hit (cdkd issue #1933)',
    });
    embeddedEcho.addResourceDependency(secureEcho);

    // Assembled via Fn::Sub on purpose; a plain String source lets verify.sh assert which region
    // answered.
    if (props.foreignParameterArn !== undefined) {
      new ssm.CfnParameter(this, 'AssembledForeignEchoParameter', {
        type: 'String',
        name: `${this.stackName}-assembled-foreign-echo`,
        value: cdk.Fn.sub('{{resolve:ssm:${TargetArn}}}', {
          TargetArn: props.foreignParameterArn,
        }),
        description:
          "Echoes the OTHER region's value through an Fn::Sub-ASSEMBLED reference (cdkd issue #2134)",
      });
    }

    new ssm.CfnParameter(this, 'MixedTypeEchoParameter', {
      type: 'String',
      name: `${this.stackName}-mixed-echo`,
      value: `{{resolve:ssm:${props.mixedTypeSourceParameterName}}}`,
      description:
        'Echoes a name that is String in region A and SecureString in region B (cdkd issue #1957)',
    });

    // SecureString in A, String in B on purpose: A is processed first, so its secret verdict
    // exists when B asks.
    new ssm.CfnParameter(this, 'MixedTypeReversedEchoParameter', {
      type: 'String',
      name: `${this.stackName}-mixed-rev-echo`,
      value: `{{resolve:ssm:${props.mixedTypeReversedSourceParameterName}}}`,
      description:
        'Echoes a name that is SecureString in region A and String in region B (cdkd issue #4105)',
    });
  }
}

export interface AssembledForeignSecretStackProps extends cdk.StackProps {
  readonly foreignSecureParameterArn: string;
  readonly keptPlaceholder?: boolean;
}

/**
 * Own stack: region-less refs make scrub refuse before reaching this one. SecureString: a String
 * is stored resolved, so the arm would pass vacuously.
 */
export class AssembledForeignSecretStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AssembledForeignSecretStackProps) {
    super(scope, id, props);

    new ssm.CfnParameter(this, 'AssembledForeignSecretEcho', {
      type: 'String',
      name: `${this.stackName}-assembled-foreign-secret-echo`,
      value: cdk.Fn.sub(
        props.keptPlaceholder
          ? '{{resolve:ssm:${UndeclaredPrefix}${TargetArn}}}'
          : '{{resolve:ssm:${TargetArn}}}',
        { TargetArn: props.foreignSecureParameterArn }
      ),
      description:
        "Echoes the OTHER region's SecureString through an Fn::Sub-ASSEMBLED reference " +
        '(cdkd issues 2134 and 2157)',
    });
  }
}
