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
  fixedSentinelToken,
  newSentinelToken,
  numberSentinel,
  numberSentinelPrefix,
  refuseResidue,
  restoreTransientValues,
  stringSentinel,
  type TransientValue,
} from './transient-stack-values.js';
import {
  type Alias,
  renameReads,
  restoreNames,
  restoreNamesIn,
  restoreReads,
} from './renamed-reads.js';
import { serverlessAuth, SNIPPET } from './serverless-auth.js';
import { renameDomainReads, singleBasePaths } from './serverless-domain.js';
import { serverlessReads } from './serverless-generated.js';
import { ANY_NAME, type Bag, isBag, isLoopKey, namesReadBy } from './template-reads.js';
import { displayAssemblyPath } from '../utils/assembly-path.js';
import { defineOwnKey } from '../utils/own-keys.js';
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
const SAM = 'AWS::Serverless-2016-10-31';
const TRANSIENT_STACK_PREFIX = 'cdkd-macro-expand-';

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
    const settles = others !== undefined;
    const token = newSentinelToken();
    // The stack's own name and ID never change, nor may a logical ID a macro derives from them.
    const fixed =
      !macros.includes(SAM) && (others === undefined || others === 'alone')
        ? token
        : fixedSentinelToken([template, ...(opts.nestedValues?.values() ?? [])]);
    const sent = buildParameterValues(template, opts.nested, opts.nestedValues, macros, token);
    const extended = macros.indexOf(LANGUAGE_EXTENSIONS);
    const later = extended >= 0 && macros.indexOf(SAM) > extended;
    const settled = later ? settleCollections(template as Bag, sent) : (template as Bag);
    if (macros.includes(SAM)) refuseUnknownAuth(settled, sent.unsettled, macros[0] === SAM);
    if (later) refuseUnknownBasePath(settled, sent.unsettled);
    const generated = generatedWithout(settled, macros, sent.unsettled);
    const source = renameUnknownReads(settled, opts.stackName, macros, others, sent, token, fixed);
    const { parameters, sentinels, unsettled, declared } = sent;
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
    const hidden = settles
      ? hideUnsettledDecisions(staged, unsettled, fixed, others, token, knownValues(sent))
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
    const standIns = others === 'alone' ? [] : [...new Set(unknownNamesRead(source, unsettled))];
    const heldBack =
      standIns.length === 0
        ? []
        : [
            `cdkd does not know the value of ${standIns.map((n) => displayIdent(n)).join(', ')} ` +
              `before the deploy, so the transforms received a stand-in for what reads it. Pass a ` +
              `literal value from the parent stack, or write the property a transform checks ` +
              `without it.`,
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
      const reason = displayAwsMessage(restoreNames(rawReason, sent.aliases));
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
    // First: what it puts back still names the aliases.
    const shown = hidden?.restore(expanded) ?? expanded;
    const visible = restoreReads(shown, sent.aliases);
    const residue = [
      transientStackName.slice(TRANSIENT_STACK_PREFIX.length),
      ...(guid !== undefined ? [guid] : []),
      token,
      fixed,
      numberSentinelPrefix(token).slice(1),
    ];
    const restored = restoreTransientValues(visible, transientStackName, sentinels, residue);
    const result = restoreDeclarations(template, restored, sent, residue);
    if (generated === undefined) heldBack.forEach((text) => logger.debug(text));
    else logger.warn(generated);
    return result;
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
function otherMacros(template: unknown, macros: readonly string[]): OtherMacros | undefined {
  if (!macros.includes(LANGUAGE_EXTENSIONS)) return undefined;
  if (macros.length === 1) return 'alone';
  const top = enumerateMacros({ Transform: (template as { Transform?: unknown }).Transform });
  if (top.at(-1) === LANGUAGE_EXTENSIONS) return 'last';
  return top[0] === LANGUAGE_EXTENSIONS ? 'before-others' : 'between';
}

/** What `node` reads whose value cdkd does not know; CloudFormation hides a `NoEcho` one too. */
function unknownNamesRead(
  template: Bag,
  unsettled: ReadonlyMap<string, UnsettledParameter>
): string[] {
  const conditions = template['Conditions'];
  return [...namesReadBy(template['Resources'], isBag(conditions) ? conditions : {})]
    .filter((name) => unsettled.has(name) && unsettled.get(name)?.noEcho !== true)
    .map((name) => unsettled.get(name)?.ref ?? name);
}

const knownValues = ({ parameters, unsettled }: SentParameters): Map<string, string> =>
  new Map(
    parameters
      .filter(({ ParameterKey }) => !unsettled.has(ParameterKey))
      .map(({ ParameterKey, ParameterValue }) => [ParameterKey, ParameterValue])
  );

/**
 * Writes out the collection of each loop over resources or their properties where the parameters it
 * names are known, as `AWS::LanguageExtensions` will. An SSM parameter is known only by its name.
 */
function settleCollections(template: Bag, sent: SentParameters): Bag {
  const values = knownValues(sent);
  const { Parameters } = template;
  const itemsOf = (node: unknown, inList: boolean): unknown[] => {
    const name = isBag(node) && Object.keys(node).length === 1 ? node['Ref'] : undefined;
    const value = typeof name === 'string' ? values.get(name) : undefined;
    const own = isBag(Parameters) && typeof name === 'string' ? Parameters[name] : undefined;
    if (value === undefined || value === '' || !isBag(own)) return [node];
    const type = String(own['Type']);
    if (isSsmParameterType(type) || (inList && holdsList(type))) return [node];
    return holdsList(type) ? value.split(',').map((item) => item.trim()) : [value];
  };
  const settle = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(settle);
    if (!isBag(node)) return node;
    const out: Bag = {};
    for (const [key, value] of Object.entries(node)) {
      const next = settle(value);
      if (isLoopKey(key) && Array.isArray(next)) {
        const items: unknown = next[1];
        const written = Array.isArray(items)
          ? items.flatMap((item) => itemsOf(item, true))
          : itemsOf(items, false);
        if (Array.isArray(items) || written[0] !== items) next[1] = written;
      }
      defineOwnKey(out, key, next);
    }
    return out;
  };
  const out = { ...template };
  for (const section of ['Resources', 'Globals']) {
    if (Object.hasOwn(template, section)) out[section] = settle(template[section]);
  }
  return out;
}

/** The first name in `value` that `accepts` takes; a computed name can be any parameter's. */
function unknownRead(
  value: unknown,
  conditions: Bag,
  unsettled: ReadonlyMap<string, UnsettledParameter>,
  accepts: (parameter: UnsettledParameter) => boolean = () => true
): string | undefined {
  const read = namesReadBy(value, conditions);
  return [...unsettled].find(
    ([name, parameter]) => (read.has(name) || read.has(ANY_NAME)) && accepts(parameter)
  )?.[0];
}

/**
 * The warning that a transform may have generated something else than CloudFormation will: a custom
 * macro can act on any value it meets, `AWS::Serverless` on those in the measured members.
 */
function generatedWithout(
  template: Bag,
  macros: readonly string[],
  unsettled: ReadonlyMap<string, UnsettledParameter>
): string | undefined {
  const custom = macros.filter((macro) => !macro.startsWith('AWS::'));
  const conditions = isBag(template['Conditions']) ? template['Conditions'] : {};
  // CloudFormation shows a transform no `NoEcho` value either.
  const unknown = (value: unknown): string | undefined =>
    unknownRead(value, conditions, unsettled, ({ noEcho }) => noEcho !== true);
  const reads = macros.includes(SAM) ? serverlessReads(template, macros[0] === SAM) : [];
  const places = new Set(
    reads.flatMap(({ path, value }) => {
      const name = unknown(value);
      return name === undefined ? [] : [`${displayIdent(name)} at ${displayIdent(path.join('.'))}`];
    })
  );
  const met = custom.length === 0 ? [] : unknownNamesRead(template, unsettled);
  if (met.length === 0 && places.size === 0) return undefined;
  const what =
    met.length === 0
      ? `AWS::Serverless received a stand-in for ${[...places].join(', ')}`
      : `the transforms, ${displaySafeTransforms(custom)} among them, received a stand-in for ` +
        [...met.map((name) => displayIdent(name)), ...places].join(', ');
  return (
    `${what}: cdkd does not know the value before the deploy, and the value can decide what is ` +
    `generated. Pass a literal value from the parent stack, or write it in this template.`
  );
}

/** `AWS::Serverless` can generate an open endpoint where it meets a function in these places. */
function refuseUnknownAuth(
  template: Bag,
  unsettled: ReadonlyMap<string, UnsettledParameter>,
  first: boolean
): void {
  const { Parameters: declared, Conditions } = template;
  const conditions = isBag(Conditions) ? Conditions : {};
  const isList = (name: string): boolean => {
    const own = isBag(declared) ? declared[name] : undefined;
    return isBag(own) && holdsList(String(own['Type']));
  };
  for (const { path, value } of serverlessAuth(template, { first, isList })) {
    // CloudFormation hides a `NoEcho` value from a snippet too, so only a direct read is refused.
    const snippet = path.at(-1) === SNIPPET;
    const name = unknownRead(
      value,
      conditions,
      unsettled,
      ({ noEcho }) => !snippet || noEcho !== true
    );
    if (name === undefined) continue;
    const verb = namesReadBy(value, conditions).has(name) ? 'reads' : 'can read';
    throw new MacroExpansionError(
      `cdkd cannot expand ${displayIdent(path.join('.'))}: it ${verb} parameter ${displayIdent(name)}, whose ` +
        `value cdkd does not know or must not reveal before the deploy, and AWS::Serverless could ` +
        `leave the endpoint without the authorization that value sets. Pass a literal value from ` +
        `the parent stack to a parameter without NoEcho, or write the value in this template.`
    );
  }
}

/** Behind `AWS::LanguageExtensions`, `AWS::Serverless` takes a base path it cannot read for none. */
function refuseUnknownBasePath(
  template: Bag,
  unsettled: ReadonlyMap<string, UnsettledParameter>
): void {
  const conditions = isBag(template['Conditions']) ? template['Conditions'] : {};
  for (const { path, value } of singleBasePaths(template)) {
    const name = unknownRead(value, conditions, unsettled, ({ noEcho }) => noEcho !== true);
    if (name === undefined) continue;
    throw new MacroExpansionError(
      `cdkd cannot expand ${displayIdent(path.join('.'))}: it reads parameter ${displayIdent(name)}, whose ` +
        `value cdkd does not know before the deploy, and AWS::Serverless would map the API to the ` +
        `root of the domain instead. Pass a literal value from the parent stack, or write the ` +
        `value in this template.`
    );
  }
}

/**
 * Where another macro runs too, keeps `AWS::LanguageExtensions` from settling what reads a value
 * cdkd does not know. A macro that runs after it is shown the alias in every place: the name of an
 * alias for a parameter differs on each run, so a logical ID derived from it never goes stale.
 */
function renameUnknownReads(
  template: unknown,
  stackName: string | undefined,
  macros: readonly string[],
  others: OtherMacros | undefined,
  sent: SentParameters,
  token: string,
  fixed: string
): Bag {
  const unknown = [...sent.unsettled].filter(([, parameter]) => parameter.noEcho !== true);
  const constant = unknown.map(([ref]) => ({ name: `${ref}Cdkd${fixed}`, ref }));
  const domains = macros.includes(SAM)
    ? renameDomainReads(template as Bag, constant)
    : { template: template as Bag, used: [] };
  const source = domains.template;
  const settles = others !== undefined && (others !== 'alone' || stackName !== undefined);
  if (!settles && domains.used.length === 0) return source;
  const everywhere =
    others === 'before-others' ||
    (others === 'between' && macros.indexOf(SAM) > macros.indexOf(LANGUAGE_EXTENSIONS));
  const aliases: Alias[] =
    others === 'alone' || !settles
      ? []
      : [
          { name: `CdkdStackName${fixed}`, ref: 'AWS::StackName' },
          { name: `CdkdStackId${fixed}`, ref: 'AWS::StackId' },
          ...unknown.map(([ref]) => ({ name: `${ref}Cdkd${token}`, ref })),
        ];
  const { template: renamed, used } = settles
    ? renameReads(source, aliases, stackName, everywhere)
    : { template: { ...source }, used: [] };
  used.push(...domains.used);
  for (const { name, ref } of used) {
    const own = sent.sentinels.find((s) => s.ref === ref);
    const constant = own === undefined || name.endsWith(fixed);
    const sentinel = constant ? stringSentinel(fixed, ref) : own.sentinel;
    if (constant) sent.sentinels.push({ ...own, sentinel, ref });
    sent.parameters.push({ ParameterKey: name, ParameterValue: sentinel });
    sent.unsettled.set(name, { ...sent.unsettled.get(ref), ref });
    const declared = sent.declared.get(ref);
    const Type = constant && declared?.['Type'] === 'Number' ? 'String' : declared?.['Type'];
    sent.declared.set(name, { Type: Type ?? 'String', NoEcho: true });
  }
  sent.aliases = used;
  // The declarations a macro is handed under the template's own names stay beside the aliases.
  if (used.length > 0) {
    renamed['Parameters'] = {
      ...(source['Parameters'] as object | undefined),
      ...Object.fromEntries(sent.declared),
    };
  }
  return renamed;
}

/**
 * Puts back the declaration of each parameter the expansion was sent another one of, or none,
 * with what a macro changed in the one it was sent.
 */
function restoreDeclarations(
  original: unknown,
  expanded: CloudFormationTemplate,
  sent: SentParameters,
  residue: readonly string[]
): CloudFormationTemplate {
  const { Parameters: after, ...rest } = expanded as unknown as Bag;
  if (!isBag(after)) return expanded;
  const { Parameters: declared } = original as Bag;
  const own = isBag(declared) ? declared : {};
  const restored: Bag = {};
  for (const [name, definition] of Object.entries(after)) {
    const alias = sent.aliases.find((a) => a.name === name);
    const was = sent.declared.get(name);
    if (alias !== undefined) {
      // It was sent as `NoEcho` already, so a macro that adds one changes nothing here.
      const given = isBag(definition) ? definition : {};
      const edited = [...new Set([...Object.keys(given), ...Object.keys(was ?? {})])].filter(
        (key) =>
          key === 'NoEcho'
            ? !declaresNoEcho(given)
            : JSON.stringify(given[key]) !== JSON.stringify(was?.[key])
      );
      if (edited.length > 0) {
        throw new MacroExpansionError(
          `A transform changed ${edited.map((key) => displayIdent(key)).join(', ')} in a declaration ` +
            `cdkd added to hold the value of ${displayIdent(alias.ref)} during the expansion, so cdkd ` +
            `cannot tell what the template should declare. Pass a literal value from the parent ` +
            `stack, or make the transform leave parameters it does not know.`
        );
      }
      if (Object.hasOwn(own, alias.ref) && !Object.hasOwn(restored, alias.ref)) {
        defineOwnKey(restored, alias.ref, own[alias.ref]);
      }
    } else if (was === undefined || !isBag(definition)) {
      defineOwnKey(restored, name, definition);
    } else {
      const changed = Object.entries(definition).filter(([key, value]) =>
        key === 'NoEcho'
          ? declaresNoEcho(definition) && !declaresNoEcho(own[name])
          : JSON.stringify(value) !== JSON.stringify(was[key])
      );
      defineOwnKey(restored, name, { ...(own[name] as Bag), ...Object.fromEntries(changed) });
    }
  }
  const Parameters = restoreNamesIn(restored, sent.aliases, 'Parameters') as Bag;
  refuseResidue('Parameters', Parameters, residue);
  return {
    ...rest,
    ...(Object.keys(Parameters).length > 0 && { Parameters }),
  } as unknown as CloudFormationTemplate;
}

interface SentParameters {
  parameters: { ParameterKey: string; ParameterValue: string }[];
  sentinels: TransientValue[];
  unsettled: Map<string, UnsettledParameter>;
  /** What is sent in place of the template's own declaration. */
  declared: Map<string, Bag>;
  aliases: readonly Alias[];
}

/**
 * Sends each parameter with the value the deploy uses. One cdkd does not know here, or must not
 * reveal (`NoEcho`), goes as a stand-in, restored to a `Ref` after the expansion. A value of the
 * parent's or a stand-in goes under a plain declaration: the template's own can refuse the
 * stand-in, look the value up in SSM, or name a resource this deploy creates.
 */
function buildParameterValues(
  template: unknown,
  nested: ReadonlySet<string> | 'unknown' | undefined,
  nestedValues: ReadonlyMap<string, string> | undefined,
  macros: readonly string[],
  token: string
): SentParameters {
  const sent: SentParameters = {
    parameters: [],
    sentinels: [],
    unsettled: new Map(),
    declared: new Map(),
    aliases: [],
  };
  const at = macros.indexOf(LANGUAGE_EXTENSIONS);
  // `AWS::LanguageExtensions` writes a value into JSON text as it is, a custom macro may escape it.
  const writer =
    at < 0
      ? 'escaped'
      : macros.length === 1 || macros.every((macro, i) => i === at || (macro === SAM && i < at))
        ? undefined
        : 'unclear';
  const params = (template as { Parameters?: unknown } | null | undefined)?.Parameters;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return sent;
  for (const [key, def] of Object.entries(params as Record<string, unknown>)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) continue;
    const own = def as Record<string, unknown>;
    const type = typeof own['Type'] === 'string' ? own['Type'] : 'String';
    const passed = nested === 'unknown' || nested?.has(key) === true;
    const noEcho = declaresNoEcho(own);
    const fallback = own['Default'];
    const hasDefault = fallback !== undefined && fallback !== null;
    if (!passed && !noEcho && hasDefault) {
      sent.parameters.push({ ParameterKey: key, ParameterValue: defaultText(fallback) });
      continue;
    }
    const list = holdsList(type);
    const known = noEcho || isSsmParameterType(type) ? undefined : nestedValues?.get(key);
    if (known === undefined) {
      const sentinel =
        type === 'Number'
          ? numberSentinel(token, sent.sentinels.length)
          : stringSentinel(token, key);
      const escape = passed || !hasDefault || needsEscape(fallback) ? writer : undefined;
      sent.sentinels.push({
        sentinel,
        ref: key,
        ...(list && { list: true }),
        ...(escape !== undefined && { escape }),
      });
      sent.unsettled.set(key, { ...(noEcho && { noEcho: true }), ...(list && { list: true }) });
      sent.parameters.push({ ParameterKey: key, ParameterValue: sentinel });
    } else {
      sent.parameters.push({ ParameterKey: key, ParameterValue: known });
    }
    sent.declared.set(key, {
      Type:
        type === 'Number' || (type === 'List<Number>' && known !== undefined)
          ? type
          : list
            ? 'CommaDelimitedList'
            : 'String',
      ...(noEcho && { NoEcho: true }),
    });
  }
  return sent;
}

function needsEscape(value: unknown): boolean {
  return typeof value === 'string' && JSON.stringify(value).slice(1, -1) !== value;
}

function holdsList(type: string): boolean {
  const inner = type.startsWith(SSM_PARAMETER_VALUE_PREFIX) ? ssmResolvedValueType(type) : type;
  return inner !== undefined && isListParameterType(inner);
}

function defaultText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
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
