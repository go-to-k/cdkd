import { Command, Option } from 'commander';
import { addAwsEndpointOptions } from 'cdk-local/internal';
import { emulateRoleViaOption } from '../options/emulate-role-via.js';
import { mixedModeEmulatorOverride } from '../../local/local-aws-wiring.js';
import { setAwsEndpointOverrideSource } from '../../utils/aws-client-defaults.js';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  stateOptions,
  parseStackRegion,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { terminalSafe } from '../../utils/display-safe.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { createLocalStartApiCommand } from './local-start-api.js';
import { registerTaskCommands } from './local-detached-tasks.js';
import { createLocalRunTaskCommand } from './local-run-task.js';
import { createLocalStartServiceCommand } from './local-start-service.js';
import { createLocalInvokeAgentCoreCommand } from './local-invoke-agentcore.js';
import { createLocalStartAgentCoreCommand } from './local-start-agentcore.js';
import { createLocalStartAlbCommand } from './local-start-alb.js';
import { createLocalStartCloudFrontCommand } from './local-start-cloudfront.js';
import { createLocalStartWebFunctionCommand } from './local-start-web-function.js';
import { createLocalStartMicrovmCommand } from './local-start-microvm.js';
import { setEmbedConfig, type EmbedHostLogger } from 'cdk-local';
import { localInvokeCommand } from './local-invoke/command.js';

export { resolveContainerImagePlan, resolveInvokeTemplateEnv } from './local-invoke/command.js';
export type { InvokeTemplateEnvResult } from './local-invoke/command.js';
export {
  applyLambdaCredentialEnv,
  applyProfileCredentialsOverlay,
  forwardAwsEnv,
} from './local-invoke/credentials.js';
export { parseEvent } from './local-invoke/event.js';
export {
  classifyExecutionRoleArnFromState,
  maybeSuggestAssumeRole,
  resolveBareAssumeRoleFromState,
  resolveExecutionRoleArnFromState,
} from './local-invoke/execution-role.js';
export type { ExecutionRoleArnLookup } from './local-invoke/execution-role.js';
export {
  materializeLambdaLayers,
  materializeLambdaLayersIncludingArns,
  resolveTmpfsForLambda,
  resolveZipImagePlan,
} from './local-invoke/image-plan.js';
export { materializeInlineCode, resolveInlineCodeFilePath } from './local-invoke/inline-code.js';
export {
  envHasCrossStackIntrinsic,
  envHasIntrinsicValue,
  readEnvOverridesFile,
  resolvePseudoParametersForInvoke,
} from './local-invoke/template-env.js';

let hostLoggerForwarding = false;

/**
 * Never fall back to cdk-local's console: its `info` writes to the reserved stdout. No log masker
 * is bound here.
 */
function forwardToCdkdLogger(
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  args: unknown[]
): void {
  if (!hostLoggerForwarding) {
    hostLoggerForwarding = true;
    try {
      getLogger()[level](message, ...args);
      return;
    } catch {
      // fall through to the stderr fallback
    } finally {
      hostLoggerForwarding = false;
    }
  }
  if (level === 'debug' && getLogger().getLevel() !== 'debug') return;
  console.error(terminalSafe(String(message)));
}

/**
 * cdk-local's logger writes `info` to stdout unless bridged to cdkd's, which would corrupt the
 * payload.
 */
const CDKD_LOCAL_HOST_LOGGER: EmbedHostLogger = {
  debug: (message, ...args) => forwardToCdkdLogger('debug', message, args),
  info: (message, ...args) => forwardToCdkdLogger('info', message, args),
  warn: (message, ...args) => forwardToCdkdLogger('warn', message, args),
  error: (message, ...args) => forwardToCdkdLogger('error', message, args),
  setLevel: (level) => getLogger().setLevel(level),
  getLevel: () => getLogger().getLevel(),
};

const CDKD_EMBED_CONFIG = {
  cliName: 'cdkd local',
  binaryName: 'cdkd',
  productName: 'cdkd',
  resourceNamePrefix: 'cdkd-local',
  awsBindMountPath: '/cdkd-aws',
  envPrefix: 'CDKD',
  sigV4StrictByDefault: false,
  sigV4OptFlag: '--strict-sigv4',
  logger: CDKD_LOCAL_HOST_LOGGER,
  workloadIdentity: 'caller',
  // The SQS sidecar is safe only while forwarders take ports from `loopbackForwarderPlan`.
  awsEmulatorSqsSidecar: true,
  deployCommand: 'cdkd deploy',
} as const;

export function createLocalCommand(): Command {
  setEmbedConfig(CDKD_EMBED_CONFIG);
  // Mixed mode: cdkd clients default to the emulator (fail closed); excepted calls opt out with
  // `realAws`.
  setAwsEndpointOverrideSource(mixedModeEmulatorOverride);

  const local = new Command('local').description(
    'Local execution of Lambda functions (RIE) and ECS task definitions (Docker required)'
  );

  const invoke = new Command('invoke')
    .description(
      'Run a Lambda function locally in a Docker container (RIE-backed). ' +
        'Target accepts a CDK display path (MyStack/MyApi/Handler) or stack-qualified logical ID ' +
        '(MyStack:MyApiHandler1234ABCD). Single-stack apps may omit the stack prefix.'
    )
    .argument('<target>', 'CDK display path or stack-qualified logical ID of the Lambda to invoke')
    .addOption(new Option('-e, --event <file>', 'JSON event payload file (default: {})'))
    .addOption(new Option('--event-stdin', 'Read event JSON from stdin').default(false))
    .addOption(
      new Option(
        '--env-vars <file>',
        'JSON env-var overrides (SAM-compatible: {"LogicalId":{"KEY":"VALUE"}})'
      )
    )
    .addOption(
      new Option(
        '--no-pull',
        'Skip docker pull (use cached image) — no-op for IMAGE local-build path; ' +
          '`docker build` does not pull base layers by default'
      )
    )
    .addOption(
      new Option(
        '--no-build',
        'Skip docker build on the IMAGE local-build path (use the previously-built tag). ' +
          'Requires the deterministic tag to already be in the local registry; errors with ' +
          'an actionable message when missing. No-op for ZIP Lambdas and the IMAGE ECR-pull path. ' +
          'Compatible with --no-pull.'
      )
    )
    .addOption(new Option('--debug-port <port>', 'Node --inspect-brk port (default: off)'))
    .addOption(
      new Option('--container-host <host>', 'Host to bind the RIE port to').default('127.0.0.1')
    )
    .addOption(
      new Option(
        '--assume-role [arn]',
        "Assume the Lambda's deployed execution role and forward STS-issued temp credentials " +
          "to the container so the handler runs with the deployed function's narrow permissions " +
          '(closes the "developer admin / function narrow" skew). Three forms: ' +
          '(1) `--assume-role <arn>` assumes the explicit ARN; ' +
          "(2) `--assume-role` (bare) auto-resolves the function's execution role ARN from the " +
          'deployed stack (requires --from-state or --from-cfn-stack; under --from-cfn-stack it ' +
          "is read from the deployed function's configuration, never in AWS Emulator mixed mode); " +
          '(3) `--no-assume-role` explicitly opts out (forces dev creds even with --from-state). ' +
          "Off by default — when omitted, the developer's shell credentials are forwarded " +
          'unchanged (SAM-compatible default). STS failures degrade to a warn + dev-creds fallback.'
      )
    )
    // Commander does not synthesize `--no-assume-role` for `--assume-role [arn]`; declare it after
    // the positive form.
    .addOption(
      new Option(
        '--no-assume-role',
        'Explicitly opt out of assuming the deployed execution role: forward your ambient AWS ' +
          'credentials (or the --profile overlay) even when --from-state is set, and suppress the ' +
          '"run with --assume-role" hint. Distinct from omitting the flag, which still prints that hint.'
      )
    )
    .addOption(emulateRoleViaOption('--assume-role'))
    .addOption(
      new Option(
        '--layer-role-arn <arn>',
        'Role to sts:AssumeRole before calling lambda:GetLayerVersion on every literal-ARN ' +
          'entry in Properties.Layers. Use only when the dev credentials cannot ' +
          'read the layer — typically cross-account layers. AWS-published public layers (e.g. ' +
          'Lambda Powertools) are readable from every account and need no role.'
      )
    )
    .addOption(
      new Option(
        '--ecr-role-arn <arn>',
        'Role ARN to assume before authenticating against ECR for cross-account / centralized ' +
          'registries. Issues sts:AssumeRole via the default credential chain and uses the ' +
          'temporary credentials for ecr:GetAuthorizationToken + docker pull. Required when the ' +
          'caller does not have direct cross-account access to the target repository. ' +
          'A same-account pull in ANY region does not need this flag: the ECR client is built ' +
          "for the image URI's own region, so crossing a region costs nothing extra."
      )
    )
    .addOption(
      new Option(
        '--from-state',
        'Read cdkd S3 state for the target stack and substitute Ref / Fn::GetAtt / Fn::Sub ' +
          'in env vars with the deployed physical IDs / attributes. ' +
          'Off by default — keep PR 1 warn-and-drop semantics; turn on for stacks already deployed via cdkd deploy.'
      ).default(false)
    )
    .addOption(
      new Option(
        '--from-cfn-stack [cfn-stack-name]',
        'Read a deployed CloudFormation stack via ListStackResources and substitute Ref / Fn::ImportValue ' +
          'in env vars with the deployed physical IDs / exports. Use for CDK apps deployed via the upstream ' +
          'CDK CLI (`cdk deploy`). Bare form uses the cdkd stack name; pass an explicit value when CFn stack name differs. ' +
          'Mutually exclusive with --from-state. An Fn::GetAtt that ListStackResources does not return can be read back from the deployed resource; see https://cdkd.dev/local-emulation-value-resolution/ for the permissions it needs and when a value is still dropped.'
      )
    )
    .addOption(
      new Option(
        '--stack-region <region>',
        'Region of the state record to read. Used with --from-state when the same stack name has state in multiple regions, ' +
          'and with --from-cfn-stack as the CFn client region (cdkd does not have a separate --cfn-stack-region flag).'
      ).argParser(parseStackRegion)
    )
    .action(withErrorHandling(localInvokeCommand));

  [...commonOptions, ...appOptions, ...contextOptions, ...stateOptions].forEach((opt) =>
    invoke.addOption(opt)
  );
  invoke.addOption(regionOption);
  addAwsEndpointOptions(invoke);

  local.addCommand(invoke);
  local.addCommand(createLocalStartApiCommand());
  local.addCommand(createLocalRunTaskCommand());
  registerTaskCommands(local);
  local.addCommand(createLocalStartServiceCommand());
  local.addCommand(createLocalInvokeAgentCoreCommand());
  local.addCommand(createLocalStartAgentCoreCommand());
  local.addCommand(createLocalStartAlbCommand());
  local.addCommand(createLocalStartCloudFrontCommand());
  local.addCommand(createLocalStartWebFunctionCommand());
  local.addCommand(createLocalStartMicrovmCommand());
  return local;
}
