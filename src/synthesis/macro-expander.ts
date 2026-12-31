import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  type Capability,
  CloudFormationClient,
  CreateChangeSetCommand,
  DeleteStackCommand,
  DescribeChangeSetCommand,
  GetTemplateCommand,
  type GetTemplateCommandOutput,
  waitUntilChangeSetCreateComplete,
} from '@aws-sdk/client-cloudformation';
import {
  CFN_TEMPLATE_BODY_LIMIT,
  CFN_TEMPLATE_URL_LIMIT,
  type CfnUploadS3ClientOpts,
  uploadCfnTemplate,
} from '../cli/upload-cfn-template.js';
import type { Logger } from '../types/config.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { MacroExpansionError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../utils/json-parse-failure.js';
import {
  isListParameterType,
  isSsmParameterType,
  SSM_PARAMETER_VALUE_PREFIX,
  ssmResolvedValueType,
} from '../utils/parameter-types.js';
import { type IncludeAssetLookup, stageIncludeSnippets } from './include-snippets.js';
import {
  hideUnsettledDecisions,
  LANGUAGE_EXTENSIONS,
  type OtherMacros,
  type UnsettledParameter,
} from './hidden-decisions.js';
import { containsMacro, enumerateMacros } from './macro-detector.js';
import { declaresNoEcho } from '../deployment/noecho-declared.js';
import {
  newSentinelToken,
  numberSentinel,
  refuseLiteralNoEcho,
  restoreTransientValues,
  stringSentinel,
  type TransientValue,
} from './transient-stack-values.js';
import { nameStack } from './stack-identity.js';
import { displayAssemblyPath } from '../utils/assembly-path.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { displayAwsMessage, displayIdent, displaySafe, safeMsg } from '../utils/display-safe.js';
import { withPasteableAwsProfile } from '../utils/pasteable-aws-profile.js';
import { SHELL_ACTIVE, shellQuote } from '../utils/pasteable-command.js';

/** Transform names are template-controlled: render each one through `displaySafe`. */
function displaySafeTransforms(names: readonly string[]): string {
  return names.map((name) => displaySafe(name)).join(', ');
}

export interface ExpandMacrosOptions {
  region: string;
  /** The `AWS::StackName` the template deploys under, where it is known before the deploy. */
  stackName?: string;
  stateBucket?: string;
  cfnClient?: CloudFormationClient;
  s3ClientOpts?: CfnUploadS3ClientOpts;
  waiterMaxWaitSeconds?: number;
  /** A nested template: the parameters its parent passes, whose Defaults are not final. */
  nested?: ReadonlySet<string> | 'unknown';
  /** The values of those `nested` parameters the parent template already settles. */
  nestedValues?: ReadonlyMap<string, string>;
  /** Finds the local source of an `AWS::Include` snippet that is a file asset of the app. */
  includeAsset?: IncludeAssetLookup;
}

const EMPIRICAL_FINDINGS_VERIFIED_2026_05_23 = true;
void EMPIRICAL_FINDINGS_VERIFIED_2026_05_23;

const WAITER_MAX_WAIT_SECONDS = 600;
const TRANSIENT_STACK_PREFIX = 'cdkd-macro-expand-';
const PARAMETER_PLACEHOLDER = 'cdkd-macro-expand-placeholder';

const EARLY_VALIDATION_MAX_ATTEMPTS = 3;
const EARLY_VALIDATION_RETRY_BASE_DELAY_MS = 2_000;

const EARLY_VALIDATION_MARKER = /AWS::EarlyValidation::/;

/**
 * Retry verdict comes from AWS's raw text, never the display message; a catch that wraps the error
 * in a new one must re-tag it.
 */
const EARLY_VALIDATION = Symbol('cdkd.macroExpansion.earlyValidationRejection');

function withEarlyValidationVerdict(
  error: MacroExpansionError,
  rawReason: string
): MacroExpansionError {
  if (EARLY_VALIDATION_MARKER.test(rawReason)) {
    (error as MacroExpansionError & { [EARLY_VALIDATION]?: boolean })[EARLY_VALIDATION] = true;
  }
  return error;
}

function isEarlyValidationRejection(err: unknown): boolean {
  return (
    err instanceof MacroExpansionError &&
    (err as MacroExpansionError & { [EARLY_VALIDATION]?: boolean })[EARLY_VALIDATION] === true
  );
}

export const retryDelays = {
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};
const CAPABILITIES: Capability[] = [
  'CAPABILITY_AUTO_EXPAND',
  'CAPABILITY_NAMED_IAM',
  'CAPABILITY_IAM',
];

/** CFn validates Parameter Type before macros run, so each placeholder must be valid for its type. */
const PARAMETER_TYPE_PLACEHOLDERS: Record<string, string> = {
  String: PARAMETER_PLACEHOLDER,
  Number: '0',
  'List<Number>': '0',
  CommaDelimitedList: '',
  'List<String>': '',
  'AWS::EC2::AvailabilityZone::Name': 'us-east-1a',
  'AWS::EC2::Image::Id': 'ami-00000000',
  'AWS::EC2::Instance::Id': 'i-00000000',
  'AWS::EC2::KeyPair::KeyName': 'placeholder-key',
  'AWS::EC2::SecurityGroup::GroupName': 'placeholder-sg',
  'AWS::EC2::SecurityGroup::Id': 'sg-00000000',
  'AWS::EC2::Subnet::Id': 'subnet-00000000',
  'AWS::EC2::Volume::Id': 'vol-00000000',
  'AWS::EC2::VPC::Id': 'vpc-00000000',
  'AWS::Route53::HostedZone::Id': 'Z00000000000000000000',
  'AWS::SSM::Parameter::Name': 'placeholder',
  'List<AWS::EC2::AvailabilityZone::Name>': 'us-east-1a',
  'List<AWS::EC2::Image::Id>': 'ami-00000000',
  'List<AWS::EC2::Instance::Id>': 'i-00000000',
  'List<AWS::EC2::SecurityGroup::GroupName>': 'placeholder-sg',
  'List<AWS::EC2::SecurityGroup::Id>': 'sg-00000000',
  'List<AWS::EC2::Subnet::Id>': 'subnet-00000000',
  'List<AWS::EC2::Volume::Id>': 'vol-00000000',
  'List<AWS::EC2::VPC::Id>': 'vpc-00000000',
  'List<AWS::Route53::HostedZone::Id>': 'Z00000000000000000000',
};

export async function expandMacros(
  template: unknown,
  opts: ExpandMacrosOptions
): Promise<CloudFormationTemplate> {
  const logger = getLogger().child('MacroExpander');

  if (!containsMacro(template)) {
    return template as CloudFormationTemplate;
  }

  for (let attempt = 1; ; attempt++) {
    try {
      return await expandMacrosAttempt(template, opts, logger);
    } catch (err) {
      if (attempt < EARLY_VALIDATION_MAX_ATTEMPTS && isEarlyValidationRejection(err)) {
        const delayMs = EARLY_VALIDATION_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
        logger.warn(
          `Macro expansion changeset was rejected by an AWS EarlyValidation hook ` +
            `(attempt ${attempt}/${EARLY_VALIDATION_MAX_ATTEMPTS}) and served no ` +
            `Processed template — retrying with a fresh transient stack in ` +
            `${delayMs / 1000}s...`
        );
        await retryDelays.sleep(delayMs);
        continue;
      }
      throw err;
    }
  }
}

async function expandMacrosAttempt(
  template: unknown,
  opts: ExpandMacrosOptions,
  logger: Logger
): Promise<CloudFormationTemplate> {
  const macros = enumerateMacros(template);
  logger.debug(
    `Macro expansion: detected transforms [${displaySafeTransforms(macros)}], starting CFn round-trip...`
  );

  const transientStackName = `${TRANSIENT_STACK_PREFIX}${randomUUID().slice(0, 16)}`;
  const changeSetName = `${transientStackName}-changeset`;
  const region = opts.region;
  const stateBucket = opts.stateBucket;
  const waiterMaxWaitSeconds = opts.waiterMaxWaitSeconds ?? WAITER_MAX_WAIT_SECONDS;

  let cfn: CloudFormationClient | undefined;
  let ownsClient = false;
  const uploads: Array<{ name: string; cleanup: () => Promise<void> }> = [];
  const unstaged: string[] = [];

  try {
    const { includeAsset } = opts;
    const others = otherMacros(template, macros);
    const token = newSentinelToken(others === 'alone' ? undefined : JSON.stringify(template));
    const identity = others === 'alone' ? undefined : nameStack(template, opts.stackName, token);
    const source = identity?.template ?? template;
    const staged =
      includeAsset === undefined || !stateBucket
        ? source
        : await stageIncludeSnippets(source, includeAsset, async (sourcePath) => {
            // One key segment: `state-bucket-ownership.ts` knows no deeper key here.
            const name = `${transientStackName}-include-${uploads.length}`;
            try {
              const uploaded = await uploadCfnTemplate({
                bucket: stateBucket,
                body: readFileSync(sourcePath, 'utf-8'),
                stackName: name,
                format: sourcePath.toLowerCase().endsWith('.json') ? 'json' : 'yaml',
                ...(opts.s3ClientOpts && { s3ClientOpts: opts.s3ClientOpts }),
              });
              uploads.push({ name, cleanup: uploaded.cleanup });
              logger.debug(
                safeMsg`Macro expansion: uploaded the AWS::Include snippet ${sourcePath} to ${uploaded.s3Uri} for the expansion.`
              );
              return uploaded.s3Uri;
            } catch (err) {
              // The asset may already be published, so the expansion can still succeed without it.
              unstaged.push(
                `cdkd could not upload the AWS::Include snippet ${displayAssemblyPath(sourcePath)} ` +
                  `to the state bucket ${displayIdent(stateBucket)} for the expansion: ${formatErr(err)}`
              );
              logger.debug('Macro expansion:', unstaged.at(-1));
              return undefined;
            }
          });
    const { parameters, sentinels, literalNoEcho, unsettled, declared } = buildParameterValues(
      source,
      opts.nested,
      opts.nestedValues,
      macros.includes(LANGUAGE_EXTENSIONS),
      others !== 'alone',
      token,
      logger
    );
    for (const { name, ref } of identity?.parameters ?? []) {
      const sentinel = sentinels.find((s) => s.ref === name);
      if (sentinel !== undefined) sentinel.ref = ref;
      // CloudFormation knows both, so it settles what reads them.
      unsettled.set(name, {});
      declared.set(name, { Type: 'String', NoEcho: true });
    }
    const hidden = macros.includes(LANGUAGE_EXTENSIONS)
      ? hideUnsettledDecisions(staged, unsettled, token, others)
      : undefined;
    const body = (hidden?.template ?? staged) as Record<string, unknown>;
    const serialized = JSON.stringify(
      declared.size === 0
        ? body
        : {
            ...body,
            Parameters: { ...(body['Parameters'] as object), ...Object.fromEntries(declared) },
          }
    );
    const standIns = [...(hidden?.held ?? [])].map(
      (name) => identity?.parameters.find((p) => p.name === name)?.ref ?? name
    );
    const heldBack =
      standIns.length === 0
        ? []
        : [
            `cdkd does not know the value of ${standIns.map((n) => displayIdent(n)).join(', ')} ` +
              `before the deploy, so the transforms after ${LANGUAGE_EXTENSIONS} received a ` +
              `stand-in text for each function that reads it. Pass a literal value from the parent ` +
              `stack, or write the property that transform checks without that function.`,
          ];

    ownsClient = opts.cfnClient === undefined;
    cfn = opts.cfnClient ?? new CloudFormationClient({ ...ambientClientDefaults(), region });

    let templateInput: { TemplateBody: string } | { TemplateURL: string };
    if (serialized.length > CFN_TEMPLATE_URL_LIMIT) {
      throw new MacroExpansionError(
        `Template is ${serialized.length} bytes, which exceeds CloudFormation's ` +
          `${CFN_TEMPLATE_URL_LIMIT}-byte TemplateURL ceiling for macro expansion. ` +
          `Shrink inline payloads (move inline lambda.Code.ZipFile to ` +
          `lambda.Code.fromAsset, etc.) or split the stack before retrying.`
      );
    }
    if (serialized.length <= CFN_TEMPLATE_BODY_LIMIT) {
      templateInput = { TemplateBody: serialized };
    } else {
      if (!stateBucket) {
        throw new MacroExpansionError(
          `Template is ${serialized.length} bytes (over ${CFN_TEMPLATE_BODY_LIMIT} ` +
            `inline limit) — cdkd needs a state bucket to upload the transient ` +
            `template for CloudFormation's TemplateURL parameter. Pass --state-bucket '<name>' ` +
            `or ensure STS GetCallerIdentity can resolve a default bucket ` +
            `('cdkd-state-<accountId>').`
        );
      }
      logger.debug(
        `Macro expansion: template is ${serialized.length} bytes (over ${CFN_TEMPLATE_BODY_LIMIT} ` +
          `inline limit) — uploading to state bucket '${stateBucket}' for TemplateURL.`
      );
      const uploaded = await uploadCfnTemplate({
        bucket: stateBucket,
        body: serialized,
        stackName: transientStackName,
        format: 'json',
        ...(opts.s3ClientOpts && { s3ClientOpts: opts.s3ClientOpts }),
      });
      templateInput = { TemplateURL: uploaded.url };
      uploads.push({ name: transientStackName, cleanup: uploaded.cleanup });
    }

    let transientStackId: string | undefined;
    try {
      const created = await cfn.send(
        new CreateChangeSetCommand({
          StackName: transientStackName,
          ChangeSetName: changeSetName,
          ChangeSetType: 'CREATE',
          ...templateInput,
          Capabilities: CAPABILITIES,
          ...(parameters.length > 0 && { Parameters: parameters }),
        })
      );
      transientStackId = created?.StackId;
    } catch (err) {
      const rawMessage = describeAwsFailure(err).detail;
      throw withEarlyValidationVerdict(
        new MacroExpansionError(
          [
            `CloudFormation rejected the macro-expansion changeset: ${displayAwsMessage(rawMessage)}`,
            ...unstaged,
          ].join('\n'),
          err instanceof Error ? err : undefined
        ),
        rawMessage
      );
    }

    let waiterFailed = false;
    let waiterError: unknown;
    let earlyValidationFailure: MacroExpansionError | undefined;
    try {
      await waitUntilChangeSetCreateComplete(
        {
          client: cfn,
          maxWaitTime: waiterMaxWaitSeconds,
          minDelay: 2,
          maxDelay: 5,
        },
        { StackName: transientStackName, ChangeSetName: changeSetName }
      );
    } catch (waiterErr) {
      waiterFailed = true;
      waiterError = waiterErr;
    }

    if (waiterFailed) {
      const desc = await cfn
        .send(
          new DescribeChangeSetCommand({
            StackName: transientStackName,
            ChangeSetName: changeSetName,
          })
        )
        .catch(() => undefined);
      const rawReason = desc?.StatusReason ?? 'unknown (DescribeChangeSet failed)';
      const reason = displayAwsMessage(rawReason);
      const status = displaySafe(desc?.Status ?? 'UNKNOWN');
      const failure = withEarlyValidationVerdict(
        new MacroExpansionError(
          [
            `CloudFormation macro expansion failed (status=${status}): ${reason}`,
            ...heldBack,
            ...unstaged,
          ].join('\n'),
          waiterError instanceof Error ? waiterError : undefined
        ),
        rawReason
      );
      // An EarlyValidation rejection happens after the transform, so the FAILED changeset still
      // serves the Processed template; it is never executed.
      if (desc?.Status !== 'FAILED' || !isEarlyValidationRejection(failure)) {
        throw failure;
      }
      earlyValidationFailure = failure;
      logger.debug(
        'Macro expansion: changeset rejected by an AWS EarlyValidation hook; ' +
          'reading the Processed template from the failed changeset (issue #6077).'
      );
    }

    let tpl: GetTemplateCommandOutput;
    try {
      tpl = await cfn.send(
        new GetTemplateCommand({
          StackName: transientStackName,
          ChangeSetName: changeSetName,
          TemplateStage: 'Processed',
        })
      );
    } catch (err) {
      if (earlyValidationFailure !== undefined) throw earlyValidationFailure;
      throw err;
    }
    if (earlyValidationFailure !== undefined) {
      // A rejection from before the transform leaves no body or unexpanded macros; keep the
      // original error and its retry verdict.
      if (tpl.TemplateBody === undefined || tpl.TemplateBody === null) {
        throw earlyValidationFailure;
      }
      if (containsMacro(parseTemplateBody(tpl.TemplateBody))) throw earlyValidationFailure;
    }
    if (tpl.TemplateBody === undefined || tpl.TemplateBody === null) {
      throw new MacroExpansionError(
        `CloudFormation returned no Processed-stage template body for the ` +
          `macro-expansion changeset. This typically indicates a CFn-side ` +
          `regression — re-run, and if the failure persists open an issue ` +
          `with the transforms involved: [${displaySafeTransforms(macros)}].`
      );
    }
    const expanded = parseTemplateBody(tpl.TemplateBody);

    if (containsMacro(expanded)) {
      const inner = enumerateMacros(expanded);
      throw new MacroExpansionError(
        `Macro expansion produced a template that still contains macros ` +
          `[${displaySafeTransforms(inner)}]. Multi-stage macros (a macro whose expansion ` +
          `emits another macro reference) are intentionally out of scope in ` +
          `cdkd v1 — see https://github.com/go-to-k/cdkd/issues/463. ` +
          `If you need this pattern, manually pre-expand the template and ` +
          `deploy the result.`
      );
    }

    logger.debug(
      `Macro expansion: success — ` +
        `${Object.keys(expanded.Resources ?? {}).length} resources after expansion.`
    );
    const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(
      transientStackId ?? ''
    )?.[0];
    const named = identity?.restore(expanded) ?? expanded;
    const visible = hidden?.restore(named) ?? named;
    const restored = restoreTransientValues(visible, transientStackName, sentinels, [
      transientStackName.slice(TRANSIENT_STACK_PREFIX.length),
      ...(guid !== undefined ? [guid] : []),
      token,
      numberSentinel(token, 0).slice(1, 11),
    ]);
    refuseLiteralNoEcho(template, restored, literalNoEcho, macros);
    return restoreDeclarations(template, restored, declared);
  } finally {
    // DeleteStack on a REVIEW_IN_PROGRESS stack cascades to its changesets; an explicit
    // DeleteChangeSet first can race on DELETE_PENDING.
    if (cfn !== undefined) {
      try {
        await cfn.send(new DeleteStackCommand({ StackName: transientStackName }));
      } catch (cleanupErr) {
        logger.warn(
          `Failed to delete transient macro-expand stack ` +
            `'${transientStackName}': ${formatErr(cleanupErr)}. ` +
            `Clean up manually via:\n  ` +
            `${withPasteableAwsProfile('aws cloudformation delete-stack')} --stack-name ${transientStackName}` +
            (region !== '' &&
            displaySafe(region, { asciiOnly: true }) === region &&
            !SHELL_ACTIVE.test(region)
              ? ` --region ${region}`
              : '')
        );
      }
    }
    for (const { name, cleanup } of uploads) {
      try {
        await cleanup();
      } catch (cleanupErr) {
        const uri = `s3://${stateBucket}/cdkd-migrate-tmp/${name}/`;
        const nameable =
          displaySafe(stateBucket, { asciiOnly: true }) === stateBucket &&
          stateBucket !== '' &&
          !SHELL_ACTIVE.test(stateBucket);
        logger.warn(
          `Failed to delete transient macro-expand template upload from ` +
            `state bucket ${displayIdent(stateBucket)} (key prefix ` +
            `'cdkd-migrate-tmp/${name}/'): ` +
            `${formatErr(cleanupErr)}. ` +
            (nameable
              ? `Sweep manually via:\n  ` +
                `${withPasteableAwsProfile('aws s3 rm')} ${shellQuote(uri)} --recursive`
              : `Sweep that key prefix manually via the S3 console: the bucket name ` +
                `cannot be printed safely on a command line.`)
        );
      }
    }
    if (ownsClient && cfn !== undefined) {
      cfn.destroy();
    }
  }
}

/** When the other macros of the template run, seen from `AWS::LanguageExtensions`. */
function otherMacros(template: unknown, macros: readonly string[]): OtherMacros {
  if (macros.length === 1 || !macros.includes(LANGUAGE_EXTENSIONS)) return 'alone';
  const top = enumerateMacros({ Transform: (template as { Transform?: unknown }).Transform });
  return top.at(-1) === LANGUAGE_EXTENSIONS ? 'last' : 'before-others';
}

/** Puts back the declaration of each parameter the expansion was sent another one of. */
function restoreDeclarations(
  original: unknown,
  expanded: CloudFormationTemplate,
  declared: ReadonlyMap<string, unknown>
): CloudFormationTemplate {
  const parameters = expanded.Parameters as Record<string, unknown> | undefined;
  if (declared.size === 0 || parameters === undefined) return expanded;
  const own = ((original as { Parameters?: unknown }).Parameters ?? {}) as Record<string, unknown>;
  const restored = Object.entries(parameters).flatMap(([name, definition]) =>
    !declared.has(name)
      ? [[name, definition] as const]
      : Object.hasOwn(own, name)
        ? [[name, own[name]] as const]
        : []
  );
  const { Parameters: _sent, ...rest } = expanded;
  return {
    ...rest,
    ...(restored.length > 0 && { Parameters: Object.fromEntries(restored) }),
  } as CloudFormationTemplate;
}

/**
 * A name of an SSM parameter the deploy does not use, or creates itself, must not be looked up
 * now: the parameter goes as the plain type its value has.
 */
function withoutLookup(def: Record<string, unknown>, type: string): Record<string, unknown> {
  return {
    Type: holdsList(type) ? 'CommaDelimitedList' : 'String',
    ...(def['NoEcho'] !== undefined && { NoEcho: def['NoEcho'] }),
  };
}

function buildParameterValues(
  template: unknown,
  nested: ReadonlySet<string> | 'unknown' | undefined,
  nestedValues: ReadonlyMap<string, string> | undefined,
  standInTemplate: boolean,
  mixed: boolean,
  token: string,
  logger: Logger
): {
  parameters: { ParameterKey: string; ParameterValue: string }[];
  sentinels: TransientValue[];
  literalNoEcho: { key: string; value: string }[];
  unsettled: Map<string, UnsettledParameter>;
  /** What is sent in place of the template's own declaration. */
  declared: Map<string, unknown>;
} {
  const parameters: { ParameterKey: string; ParameterValue: string }[] = [];
  const sentinels: TransientValue[] = [];
  const literalNoEcho: { key: string; value: string }[] = [];
  const unsettled = new Map<string, UnsettledParameter>();
  const declared = new Map<string, unknown>();
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    return { parameters, sentinels, literalNoEcho, unsettled, declared };
  }
  const params = (template as Record<string, unknown>)['Parameters'];
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { parameters, sentinels, literalNoEcho, unsettled, declared };
  }
  for (const [key, def] of Object.entries(params as Record<string, unknown>)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) continue;
    const own = def as Record<string, unknown>;
    const ownType = typeof own['Type'] === 'string' ? own['Type'] : undefined;
    const passed = nested === 'unknown' || nested?.has(key) === true;
    const noEcho = declaresNoEcho(own);
    const hasDefault = own['Default'] !== undefined && own['Default'] !== null;
    const ssm = ownType !== undefined && isSsmParameterType(ownType);
    const plain = ssm && (passed || noEcho || !hasDefault);
    const defObj = plain ? withoutLookup(own, ownType) : own;
    if (plain) declared.set(key, defObj);
    const defDefault = defObj['Default'];
    const defType = plain ? (defObj['Type'] as string) : ownType;
    const known = standInTemplate && passed && !noEcho && !ssm ? nestedValues?.get(key) : undefined;
    const sentinel =
      known === undefined
        ? sentinelFor(defObj, defType, passed, token, sentinels.length)
        : undefined;
    if (sentinel !== undefined) {
      // `AWS::LanguageExtensions` leaves a NoEcho value to the deploy, and the rest is marked.
      const jsonUnsafe = (!standInTemplate || noEcho) && isJsonUnsafe(defDefault);
      sentinels.push({ sentinel, ref: key, ...(jsonUnsafe && { jsonUnsafe: true }) });
    }
    const value =
      sentinel ??
      known ??
      (plain ? 'placeholder,placeholder' : stringifyParamDefault(defDefault, defType, key, logger));
    if (sentinel !== undefined) {
      unsettled.set(key, { ...(noEcho && { noEcho }) });
    } else if (
      standInTemplate &&
      known === undefined &&
      (passed || noEcho || defDefault === undefined)
    ) {
      const text = stringSentinel(token, sentinels.length);
      const jsonUnsafe = noEcho && [defDefault, defObj['AllowedValues']].flat().some(isJsonUnsafe);
      sentinels.push({ sentinel: text, ref: key, ...(jsonUnsafe && { jsonUnsafe: true }) });
      unsettled.set(key, {
        text,
        ...(noEcho && { noEcho }),
        ...(!passed && !plain && { known: true }),
        ...(defType !== undefined && holdsList(defType) && { list: true }),
      });
    }
    if (sentinel === undefined && noEcho && defDefault !== undefined && defDefault !== null) {
      literalNoEcho.push({ key, value });
    }
    if (mixed && !noEcho && unsettled.has(key)) declared.set(key, { ...defObj, NoEcho: true });
    parameters.push({ ParameterKey: key, ParameterValue: value });
  }
  return { parameters, sentinels, literalNoEcho, unsettled, declared };
}

function isJsonUnsafe(value: unknown): boolean {
  return typeof value === 'string' && JSON.stringify(value).slice(1, -1) !== value;
}

function holdsList(type: string): boolean {
  const inner = type.startsWith(SSM_PARAMETER_VALUE_PREFIX) ? ssmResolvedValueType(type) : type;
  return inner !== undefined && isListParameterType(inner);
}

/**
 * A parameter whose value cdkd does not know here (no Default, or one a nested template's parent
 * passes) or must not reveal (NoEcho) is sent as a sentinel, restored to
 * a `Ref` after expansion. A constrained one keeps its Default, since CFn validates the value
 * before macros run.
 */
function sentinelFor(
  def: Record<string, unknown>,
  type: string | undefined,
  passed: boolean,
  token: string,
  index: number
): string | undefined {
  const hasDefault = def['Default'] !== undefined && def['Default'] !== null;
  const noEcho = declaresNoEcho(def);
  if (hasDefault && !noEcho && !passed) return undefined;
  if (def['AllowedValues'] !== undefined) return undefined;
  if (type === 'String') {
    const value = stringSentinel(token, index);
    const min = Number(def['MinLength'] ?? 0);
    const max = Number(def['MaxLength'] ?? Infinity);
    if (value.length < min || value.length > max) return undefined;
    return matchesAllowedPattern(def['AllowedPattern'], value) ? value : undefined;
  }
  if (def['AllowedPattern'] !== undefined) return undefined;
  if (type === 'Number' && def['MinValue'] === undefined && def['MaxValue'] === undefined) {
    return numberSentinel(token, index);
  }
  return undefined;
}

function matchesAllowedPattern(pattern: unknown, value: string): boolean {
  if (pattern === undefined) return true;
  if (typeof pattern !== 'string') return false;
  try {
    return new RegExp(`^(?:${pattern})$`).test(value);
  } catch {
    return false;
  }
}

function stringifyParamDefault(
  value: unknown,
  type: string | undefined,
  paramKey: string,
  logger: Logger
): string {
  if (value !== undefined && value !== null) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
      return JSON.stringify(value);
    } catch {
      // Fall through to the placeholder below.
    }
  }
  if (type !== undefined) {
    const known = PARAMETER_TYPE_PLACEHOLDERS[type];
    if (known !== undefined) return known;
    // CFn validates SSM `Value<List<*>>` / `Value<CommaDelimitedList>` values as lists before
    // macros run.
    if (type.startsWith(SSM_PARAMETER_VALUE_PREFIX)) {
      const inner = ssmResolvedValueType(type);
      if (inner !== undefined && isListParameterType(inner)) {
        return 'placeholder,placeholder';
      }
      return 'placeholder';
    }
    // Template-derived values: render with `displayIdent` outside cdkd's quotes, since a `'` in
    // them would close the quotes.
    logger.warn(
      `Parameter ${displayIdent(paramKey)} has unrecognized CFn Type ` +
        `${displayIdent(type)}; using a generic ` +
        `string placeholder for the transient macro-expansion changeset. If CFn rejects ` +
        `the changeset with a type error, file an issue with the offending Type.`
    );
    return PARAMETER_PLACEHOLDER;
  }
  return PARAMETER_PLACEHOLDER;
}

/** GetTemplate's TemplateBody can arrive as a parsed object despite the SDK's string type. */
function parseTemplateBody(body: unknown): CloudFormationTemplate {
  let parsed: unknown;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      // JSON.parse errors quote the input, which can hold plaintext secrets: keep that text out of
      // the message and `cause`.
      getLogger()
        .child('MacroExpander')
        .debug(
          safeMsg`Processed-stage template body failed to parse: ${parseFailureDebugDetail(err)}`
        );
      throw new MacroExpansionError(
        `CloudFormation returned a non-JSON Processed-stage template body. ` +
          `cdkd's macro-expansion path only supports JSON-shaped synth ` +
          `templates (CDK apps emit JSON by default). Cause: ` +
          `${describeJsonParseFailure(err, utf8ByteLength(body))}`
      );
    }
  } else if (body && typeof body === 'object' && !Array.isArray(body)) {
    parsed = body;
  } else {
    throw new MacroExpansionError(
      `CloudFormation returned an unexpected TemplateBody shape (${typeof body}). ` +
        `Expected a JSON string or parsed object.`
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MacroExpansionError(
      `CloudFormation returned a malformed Processed-stage template body — ` +
        `expected a JSON object at the top level, got ` +
        `${Array.isArray(parsed) ? 'array' : typeof parsed}.`
    );
  }
  const resources = (parsed as Record<string, unknown>)['Resources'];
  if (
    resources !== undefined &&
    (typeof resources !== 'object' || resources === null || Array.isArray(resources))
  ) {
    throw new MacroExpansionError(
      `CloudFormation returned a malformed Processed-stage template body — ` +
        `'Resources' must be an object map, got ` +
        `${resources === null ? 'null' : Array.isArray(resources) ? 'array' : typeof resources}.`
    );
  }
  return parsed as CloudFormationTemplate;
}

function formatErr(err: unknown): string {
  return displayAwsMessage(describeAwsFailure(err).detail);
}
