import { Command, Option } from 'commander';
import { withErrorHandling } from '../../utils/error-handler.js';
import { cdkdHostSynthesizer } from './local-host-synthesizer.js';
import {
  addAlbSpecificOptions,
  addCommonEcsServiceOptions,
  albStrategy,
  runEcsServiceEmulator,
  type EcsServiceEmulatorOptions,
} from './ecs-service-emulator.js';
import { cdkdExtraStateProviders } from './local-state-source.js';
import { adoptRegionFlag } from '../region-options.js';

export interface LocalStartAlbOptions extends EcsServiceEmulatorOptions {
  fromState: boolean;
  stateBucket?: string;
  statePrefix: string;
}

export function createLocalStartAlbCommand(): Command {
  // Do not call `setEmbedConfig` here: it would reset cdkd's branding to `cdkl`.
  const cmd = new Command('start-alb')
    .description(
      'Run an Application Load Balancer locally: name the ALB, and cdk-local boots the ECS ' +
        'service(s) behind its listeners and stands up a local front-door on each listener port ' +
        'that round-robins across the running replicas and routes its listener rules across the ' +
        'backing services — a stable host endpoint, like behind a real load balancer. The ' +
        'symmetric ALB counterpart of `start-api`. Each <target> accepts a CDK display path ' +
        '(MyStack/MyAlb) or stack-qualified logical ID; single-stack apps may omit the stack ' +
        'prefix. Supports HTTP and HTTPS listeners — by default a cloud-HTTPS listener is ' +
        'served over plain HTTP locally (with X-Forwarded-Proto: https preserved). Pass --tls ' +
        '(or --tls-cert / --tls-key) to terminate TLS locally with a self-signed or ' +
        'user-supplied cert. All six ALB rule-condition fields are honored ' +
        '(path-pattern / host-header / http-header / http-request-method / query-string / ' +
        'source-ip); forward (single and weighted), redirect, and fixed-response actions; and ' +
        'ECS or Lambda targets (a Lambda target group is invoked locally via the Lambda RIE). ' +
        'authenticate-cognito / authenticate-oidc actions enforce a local Bearer-JWT check ' +
        '(or AWSELBAuthSessionCookie pass-through) against the same JWKS / OIDC discovery URL ' +
        "the deployed ALB would; use --bearer-token '<jwt>' to inject a default token or " +
        '--no-verify-auth to disable the guard. Omit <targets> in an interactive terminal to ' +
        'multi-select the load balancers from a list.'
    )
    .argument(
      '[targets...]',
      'One or more CDK display paths or stack-qualified logical IDs of the AWS::ElasticLoadBalancingV2::LoadBalancer resources to run (omit to multi-select interactively in a TTY)'
    )
    .addOption(
      new Option(
        '--from-state',
        "Read cdkd's S3 state for the target stack and substitute Ref / Fn::GetAtt / Fn::Sub / " +
          'Fn::ImportValue / Fn::GetStackOutput intrinsics in container images, environment ' +
          'variables, secrets, role ARNs, and volumes of the ECS services behind the ALB, and in ' +
          "the environment variables of its Lambda target groups' functions. Mutually exclusive " +
          'with --from-cfn-stack.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--state-bucket <bucket>',
        'S3 bucket for --from-state. Falls back to CDKD_STATE_BUCKET env or cdk.json context.cdkd.stateBucket. ' +
          'Also receives the transient upload of a CloudFormation-macro template too large to expand inline.'
      )
    )
    .addOption(
      new Option('--state-prefix <prefix>', 'S3 key prefix for --from-state state files.').default(
        'cdkd'
      )
    )
    .action(
      withErrorHandling(async (targets: string[], options: LocalStartAlbOptions) => {
        await runEcsServiceEmulator(
          targets,
          options,
          albStrategy(options),
          cdkdExtraStateProviders,
          cdkdHostSynthesizer(() => options)
        );
      })
    );

  addAlbSpecificOptions(cmd);
  return adoptRegionFlag(addCommonEcsServiceOptions(cmd));
}
