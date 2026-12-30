import { Command, InvalidArgumentError, Option } from 'commander';
import { DEFAULT_STATE_PREFIX } from './commands/state-file-keys.js';
import { nullPrototypeRecord } from '../utils/own-keys.js';
import { removeProtectionTypeList } from '../provisioning/remove-protection-types.js';
import { resourceTimeoutOptions } from './options/resource-timeout.js';
import { parsePositiveIntegerOption } from './arg-parser.js';
import {
  allowUnsupportedTypesOption,
  preferSdkRouteOption,
  allowUnsupportedPropertiesOption,
  recreateViaCcApiOption,
  pinCcApiOption,
  recreateViaSdkProviderOption,
  replaceResourceOption,
} from './options/provisioning-route.js';

export {
  parseDuration,
  resourceTimeoutOptions,
  validateResourceTimeouts,
  effectiveResourceTimeoutMs,
} from './options/resource-timeout.js';
export type { ResourceTimeoutOption } from './options/resource-timeout.js';
export {
  parseAllowUnsupportedTypesToken,
  allowUnsupportedTypesOption,
  parsePreferSdkRouteToken,
  resetDeprecatedAliasWarning,
  parseAllowUnsupportedPropertiesToken,
  preferSdkRouteOption,
  allowUnsupportedPropertiesOption,
  parseRecreateViaCcApiToken,
  recreateViaCcApiOption,
  parseRecreateViaSdkProviderToken,
  parsePinCcApiToken,
  pinCcApiOption,
  recreateViaSdkProviderOption,
  parseReplaceResourceToken,
  replaceResourceOption,
  diffReplaceResourceOption,
} from './options/provisioning-route.js';
export {
  parseAssumeRoleToken,
  normalizeStartApiAssumeRole,
  effectiveAssumeRoleArn,
} from './options/assume-role.js';
export type { AssumeRoleOption } from './options/assume-role.js';

export function parseContextOptions(contextArgs?: string[]): Record<string, string> {
  // Null prototype: on {}, `-c __proto__=x` hits the prototype setter and the value is lost.
  const context = nullPrototypeRecord<string>();
  if (contextArgs) {
    for (const arg of contextArgs) {
      const eqIndex = arg.indexOf('=');
      if (eqIndex > 0) {
        context[arg.substring(0, eqIndex)] = arg.substring(eqIndex + 1);
      }
    }
  }
  return context;
}

export const commonOptions = [
  new Option('--verbose', 'Enable verbose logging').default(false),
  new Option('--profile <profile>', 'AWS profile'),
  new Option(
    '--role-arn <arn>',
    'IAM role ARN to assume for AWS API calls (env: CDKD_ROLE_ARN); the role needs the actions for the resource types you deploy plus the bookkeeping actions cdkd itself issues, because cdkd makes raw service API calls and does not route through CloudFormation, so CDK CLI deploy-roles will NOT work. Combines with --profile: the profile supplies the base credentials the role is assumed FROM, and the role is what every later AWS call runs as'
  ),
  new Option(
    '-y, --yes',
    'Automatically answer interactive prompts with the recommended response (e.g. confirm destroy)'
  ).default(false),
];

export const regionOption = new Option(
  '--region <region>',
  'Use the indicated AWS region as the default region (overrides AWS_REGION, AWS_DEFAULT_REGION and your AWS profile)'
);

export const appOptions = [
  new Option(
    '-a, --app <command>',
    'CDK app command (e.g., "node app.ts") or path to a pre-synthesized cloud assembly directory. Falls back to cdk.json or CDKD_APP env'
  ),
  new Option('--output <path>', 'Output directory for synthesis').default('cdk.out'),
];

export function statePrefixOption(description = 'S3 key prefix for state files'): Option {
  return new Option('--state-prefix <prefix>', description)
    .default(DEFAULT_STATE_PREFIX)
    .argParser(parseStatePrefix);
}

export const stateOptions = [
  new Option(
    '--state-bucket <bucket>',
    'S3 bucket for state storage. Falls back to CDKD_STATE_BUCKET env or cdk.json'
  ),
  statePrefixOption(),
];

/**
 * Refusing < and > makes a pasted '<prefix>' placeholder fail closed; other values stay verbatim,
 * or state keys change.
 */
export function parseStatePrefix(value: string): string {
  if (value.includes('<') || value.includes('>')) {
    throw new InvalidArgumentError(
      "a state prefix cannot contain '<' or '>': that is a placeholder cdkd printed in a " +
        'suggested command for a value it could not show. Replace it with your actual prefix.'
    );
  }
  return value;
}

export const stackOptions = [new Option('--stack <name>', 'Stack name to operate on')];

/**
 * Refuse blank values: '' reads as absent, which means all regions and widens destructive
 * commands. Never trim or rewrite others.
 */
export function parseStackRegion(value: string): string {
  if (value.trim() === '') {
    throw new InvalidArgumentError(
      `expected a region name (e.g. us-east-1), got ${value === '' ? 'an empty value' : 'whitespace only'}. ` +
        'Omit the flag entirely to operate on every region a stack has state in.'
    );
  }
  return value;
}

/**
 * cdk-local's inherited --stack-region needs this too: '' is not nullish, so it would override the
 * region fallbacks.
 */
export function guardStackRegionOptions(cmd: Command): void {
  for (const option of cmd.options) {
    if (option.long === '--stack-region' && option.parseArg === undefined) {
      option.argParser(parseStackRegion);
    }
  }
  for (const sub of cmd.commands) guardStackRegionOptions(sub);
}

/** Providers read process.env.CDKD_NO_WAIT, not the parsed option. */
export const noWaitOption = new Option(
  '--no-wait',
  'Skip waiting for async resources to stabilize (RDS, ElastiCache, NAT Gateway, EC2 Instance, ELBv2 LoadBalancer, Lambda MicroVM Image, Bedrock AgentCore Runtime, EventBridge Archive, Connect Instance, VPC Endpoint, GameLift game server group, ECS Service steady state, Auto Scaling instance refresh under --update-policy, Lambda event source mapping, DynamoDB Kinesis streaming destination and Contributor Insights, ECS cluster Service Connect attachments, EFS access point and backup policy, EMR automatic scaling policy, RDS DB proxy target registration, EC2 instance monitoring, metadata options and IAM instance profile changes; an AutoScalingReplacingUpdate still waits for its new instances, and a Lambda alias CodeDeploy deployment for its traffic shift; a Fn::GetAtt of a value that exists only once a resource is ready, or that an RDS instance update changed and has not applied yet (a port, a CA certificate, a Multi-AZ standby zone), or a custom resource invoked after one, still waits for it)'
);

export const fullWaitOption = new Option(
  '--full-wait',
  'Also wait for stabilizations cdkd skips by default, matching CloudFormation (CloudFront Distribution Deployed, Route 53 hosted zone, record and VPC association changes reaching INSYNC, RDS Multi-AZ DB cluster and DB instance parameter group waits through storage optimization; raise --resource-timeout for the RDS type on a long one)'
);

export function validateWaitFlags(opts: { wait?: boolean; fullWait?: boolean }): void {
  if (opts.wait === false && opts.fullWait === true) {
    throw new Error(
      '--no-wait and --full-wait cannot be combined: --no-wait skips stabilization waits, --full-wait adds them. Pick one.'
    );
  }
}

/**
 * CDKD_WAIT_FLAGS_AVAILABLE gates provider hints that name wait flags; set it only in commands
 * that declare them.
 */
export function applyWaitFlagEnv(opts: { wait?: boolean; fullWait?: boolean }): void {
  validateWaitFlags(opts);
  process.env['CDKD_WAIT_FLAGS_AVAILABLE'] = 'true';
  if (opts.wait === false) {
    process.env['CDKD_NO_WAIT'] = 'true';
  }
  if (opts.fullWait === true) {
    process.env['CDKD_FULL_WAIT'] = 'true';
  }
}

export const aggressiveVpcParallelOption = new Option(
  '--no-aggressive-vpc-parallel',
  'Disable the default relaxation of CDK-injected VPC route DependsOn (on by default; opt out to keep the strict CDK ordering)'
);

/**
 * The guard also fires without any --recreate-via-* or --replace flag, so help text must not scope
 * this flag to them or list types exhaustively.
 */
export const forceStatefulRecreationOption = new Option(
  '--force-stateful-recreation',
  'Deprecated: removed in v1.0.0, which replaces a resource without a flag where it can ' +
    'create the new one first. ' +
    'Accept possible data loss on replacement. Required for stateful types ' +
    'and types that may hold what the template does not on the ' +
    '--recreate-via-cc-api / --recreate-via-sdk-provider pre-flight, with ' +
    '--replace, AND on the paths a plain deploy reaches with no flag: a ' +
    'template immutable-property change, and an in-place update the ' +
    'provisioning layer rejects. Stateful types are databases, filesystems, ' +
    'KMS keys, table / vector storage, source repositories, and more; ' +
    'https://cdkd.dev/cli-deploy-safety/ explains the guard. S3 buckets and log ' +
    'groups are the conditional cases: at pre-flight, a non-empty bucket, or ' +
    'a log group with retention, with log streams, or whose emptiness the ' +
    'probe could not settle; mid-deploy, ANY bucket or log group, because the ' +
    'emptiness probe cannot run there. The two probes differ on failure — the ' +
    'bucket fails open, the log group closed. Destroy + recreate can lose ALL ' +
    'data in the resource — no automatic data migration. Full opt-in for CI ' +
    "use: --recreate-via-cc-api '<id>' --force-stateful-recreation --yes."
).default(false);

export const replaceOption = new Option(
  '--replace',
  'Deprecated: removed in v1.0.0, which replaces a resource without a flag where it can ' +
    'create the new one first. ' +
    'Replace (DELETE + CREATE) a resource whose in-place update is rejected because an ' +
    'immutable property changed and AWS exposes no update API for it (e.g. Lambda LayerVersion ' +
    'content, EFS AccessPoint, ECS TaskDefinition, ApiGatewayV2 immutable fields). Without this ' +
    'flag such a change fails the deploy. Stateful types (RDS / DynamoDB / EFS / any S3 bucket / ' +
    'any Logs log group / etc.) and types that may hold what the template does not ALSO require --force-stateful-recreation since the replacement ' +
    'is a data-losing DELETE + CREATE — mid-deploy neither emptiness probe can run, so both ' +
    'conditional types count as stateful there.'
).default(false);

export const useCdkBootstrapAssetsOption = new Option(
  '--use-cdk-bootstrap-assets',
  'Publish assets to the CDK bootstrap bucket/repo named by the asset manifest verbatim, ' +
    'skipping the cdkd asset-storage redirection even when this region is opted in via ' +
    "'cdkd bootstrap'. For apps deployed via both CloudFormation and cdkd during a migration " +
    'window. Per-app pin: cdk.json context.cdkd.useCdkBootstrapAssets. Also suppresses the ' +
    "legacy-mode 'cdk gc' notice."
).default(false);

export const strictGetattOption = new Option(
  '--strict-getatt',
  'Fail the deploy on ANY Fn::GetAtt that falls back to the physical ID because cdkd cannot ' +
    'construct the attribute (default: warn and use the physical ID, hard-failing only when ' +
    'the fallback is knowably wrong — an *Arn attribute with a non-ARN value or a *Url ' +
    'attribute with a non-http(s) value). Also fails the deploy when a stack Output cannot ' +
    'be resolved (default: warn and store no value).'
).default(false);

export const allowUnaddressedOption = new Option(
  '--allow-unaddressed',
  'Exit 0 even when the deploy left a resource unaddressed — a DELETE the provider could ' +
    'not issue, or a replacement whose old resource survives untracked (default: exit 2, ' +
    'matching cdkd destroy). The summary rows and warnings are printed either way; only the ' +
    'exit code changes.'
).default(false);

export const noCfnFallbackOption = new Option(
  '--no-cfn-fallback',
  'Do not fall back to CloudFormation (ListExports / stack outputs) when an Fn::ImportValue / ' +
    'Fn::GetStackOutput reference is not found in cdkd state (default: fall back, so producers ' +
    'still managed by CloudFormation can be referenced). Under this flag cdkd deploy also deploys ' +
    'a dependency stack CloudFormation manages, instead of leaving it alone'
);

export const annotationMessageOptions = [
  new Option('--strict', 'Do not proceed with stacks carrying warning annotations').default(false),
  new Option(
    '--ignore-errors',
    'Ignore error annotations from stack synthesis, which will likely produce an invalid deployment'
  ).default(false),
];

export function exclusivelyOption(command: 'deploy' | 'destroy' | 'diff' | 'validate'): Option {
  return new Option(
    '-e, --exclusively',
    {
      deploy: 'Only deploy requested stacks, do not include dependencies',
      diff: 'Only diff requested stacks, do not include dependencies',
      validate: 'Only validate requested stacks, do not include dependencies',
      destroy: 'Only destroy requested stacks, do not include the stacks that depend on them',
    }[command]
  ).default(false);
}

export const deployOptions = [
  new Option('--concurrency <number>', 'Maximum concurrent resource operations')
    .default(20)
    .argParser(parsePositiveIntegerOption),
  new Option('--stack-concurrency <number>', 'Maximum concurrent stack deployments')
    .default(4)
    .argParser(parsePositiveIntegerOption),
  new Option(
    '--asset-publish-concurrency <number>',
    'Maximum concurrent asset publish operations (S3 uploads + ECR push)'
  )
    .default(8)
    .argParser(parsePositiveIntegerOption),
  new Option('--image-build-concurrency <number>', 'Maximum concurrent Docker image builds')
    .default(4)
    .argParser(parsePositiveIntegerOption),
  new Option('--dry-run', 'Show changes without applying').default(false),
  new Option('--skip-assets', 'Skip asset publishing').default(false),
  new Option('--no-rollback', 'Skip rollback on deployment failure'),
  new Option(
    '--no-auto-asset-storage',
    'Do not auto-create cdkd-owned asset storage (asset bucket + container-asset ECR repo + ' +
      "marker) on the first deploy into a region not yet opted in via 'cdkd bootstrap'. " +
      'Deploys into such regions stay in legacy mode (CDK bootstrap destinations). ' +
      'Per-app opt-out: cdk.json context.cdkd.autoAssetStorage: false.'
  ),
  new Option(
    '--no-capture-observed-state',
    'Skip capturing AWS-current properties after each create/update ' +
      '(adds a fire-and-forget readCurrentState per resource so cdkd drift can ' +
      'compare against the real deploy-time AWS snapshot instead of the ' +
      'template). On by default. Disable when deploy speed matters more than ' +
      'rich drift detection — falls back to comparing against template ' +
      'properties (the pre-v3 behavior).'
  ),
  // No default, so unset stays undefined and resolveUpdatePolicy can fall through to cdk.json.
  new Option(
    '--update-policy',
    "Honor the template's UpdatePolicy attributes cdkd supports " +
      '(the Auto Scaling group policies: AutoScalingScheduledAction, AutoScalingRollingUpdate, ' +
      'AutoScalingInstanceRefresh, AutoScalingReplacingUpdate). ' +
      'Skipped by default. Per-app: cdk.json context.cdkd.updatePolicy: true.'
  ),
  new Option(
    '--no-update-policy',
    'Skip UpdatePolicy attributes (the default). Overrules ' +
      'cdk.json context.cdkd.updatePolicy: true.'
  ),
  new Option(
    '--prefix-user-supplied-names',
    'Opt in to LEGACY behavior: prepend the stack name to physical names the ' +
      'user explicitly supplied in their CDK code (e.g. `new iam.Role(this, ' +
      '"X", { roleName: "my-role" })` → AWS resource named `MyStack-my-role` ' +
      'instead of `my-role`). Since v0.94.0 the default is to NOT prefix ' +
      'user-supplied names — this flag restores the pre-v0.94.0 behavior on ' +
      'Pattern B providers (IAM Role / User / Group / InstanceProfile / ManagedPolicy / ELBv2 ' +
      'LoadBalancer / TargetGroup). Enable via this flag, ' +
      'CDKD_PREFIX_USER_SUPPLIED_NAMES=true, or ' +
      'cdk.json context.cdkd.prefixUserSuppliedNames=true. `cdkd diff` takes ' +
      'the same flag to preview it.'
  ).default(false),
  // Do not declare --no-prefix-user-supplied-names: both forms would collapse to one Commander
  // key; an argv walk detects it.
  noWaitOption,
  fullWaitOption,
  aggressiveVpcParallelOption,
  exclusivelyOption('deploy'),
  allowUnsupportedTypesOption,
  preferSdkRouteOption,
  allowUnsupportedPropertiesOption,
  recreateViaCcApiOption,
  recreateViaSdkProviderOption,
  pinCcApiOption,
  forceStatefulRecreationOption,
  replaceOption,
  replaceResourceOption,
  useCdkBootstrapAssetsOption,
  strictGetattOption,
  noCfnFallbackOption,
  allowUnaddressedOption,
  ...resourceTimeoutOptions,
];

/** Not variadic: `<value...>` would swallow the stack name that follows. */
export function collectRepeated(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export const contextOptions = [
  new Option(
    '-c, --context <key=value>',
    'Set context values (can be specified multiple times)'
  ).argParser(collectRepeated),
  new Option('--lookups', 'Perform context lookups (the default)'),
  new Option(
    '--no-lookups',
    'Do not perform context lookups: synthesis fails if context lookups need to be performed'
  ),
];

/**
 * Do not spread resourceTimeoutOptions here: cdkd orphan reuses destroyOptions but never deletes,
 * so it would advertise flags it ignores.
 */
export const destroyOptions = [
  new Option('-f, --force', 'Do not ask for confirmation before destroying the stacks').default(
    false
  ),
  new Option(
    '--remove-protection',
    'Bypass deletion protection on protected resources by flipping the per-resource ' +
      'protection flag off in-place before delete. Covers stack-level terminationProtection ' +
      `(CDK property) and resource-level protection on ${removeProtectionTypeList()}.`
  ).default(false),
  allowUnsupportedTypesOption,
];

/** Keep out of destroyOptions: cdkd orphan shares that array and never deletes AWS resources. */
export const skipFinalSnapshotOption = new Option(
  '--skip-final-snapshot',
  'Delete resources whose DeletionPolicy (or, on replacements, UpdateReplacePolicy) is ' +
    "'Snapshot' — including an RDS DB cluster or standalone DB instance with no " +
    "DeletionPolicy, whose CloudFormation default is 'Snapshot' — WITHOUT creating " +
    'the final snapshot the policy promises (DATA LOSS — ' +
    'explicit opt-out of CloudFormation parity). By default cdkd creates the final ' +
    'snapshot for every CloudFormation-supported type (RDS DBInstance / DBCluster, ' +
    'Neptune / DocDB clusters, ElastiCache CacheCluster / ReplicationGroup, Redshift ' +
    'Cluster, EC2 Volume) and refuses the delete when it cannot — e.g. a resource ' +
    'managed via the Cloud Control API route, whose delete has no final-snapshot ' +
    "parameter. On 'cdkd rollback' the flag governs the rolled-back CREATE's " +
    'DeletionPolicy; a reverse-replacement delete of the NEW resource keeps its own ' +
    'bounded UpdateReplacePolicy behavior and is unaffected.'
).default(false);

export const noLocalCustomResourcesOption = new Option(
  '--no-local-custom-resources',
  "Under --aws-emulator, invoke custom resource functions in AWS Emulator's own Lambda runtime " +
    'instead of running them locally in the official Lambda runtime image (Docker). A no-op ' +
    'without --aws-emulator.'
);

export const diffPrefixUserSuppliedNamesOption = new Option(
  '--prefix-user-supplied-names',
  'Preview deploy --prefix-user-supplied-names: keep the legacy stack-name prefix on ' +
    'user-supplied physical names. Without it, a resource an earlier deploy named with ' +
    'the prefix shows as the replacement the default deploy makes when it updates it. ' +
    'Enable via this flag, CDKD_PREFIX_USER_SUPPLIED_NAMES=true, or ' +
    'cdk.json context.cdkd.prefixUserSuppliedNames=true.'
).default(false);

// No default: unset must stay undefined so resolveUpdatePolicy falls through to cdk.json.
export const diffUpdatePolicyOptions: readonly Option[] = [
  new Option(
    '--update-policy',
    "Preview the template's UpdatePolicy attributes as deploy --update-policy honors them " +
      '(an AutoScalingReplacingUpdate shows as a replacement). ' +
      'Per-app: cdk.json context.cdkd.updatePolicy: true.'
  ),
  new Option(
    '--no-update-policy',
    'Preview without UpdatePolicy attributes (the default). Overrules ' +
      'cdk.json context.cdkd.updatePolicy: true.'
  ),
];
