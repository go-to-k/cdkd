import { GetRoleCommand, GetUserCommand } from '@aws-sdk/client-iam';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import type { Logger } from '../../../types/config.js';
import { PartialFailureError } from '../../../utils/error-handler.js';
import { S3StateBackend, type StackStateRef } from '../../../state/s3-state-backend.js';
import { producerRecordKey } from '../../../state/record-keys.js';
import { createCrossStackWriterLoader } from '../../../deployment/cross-stack-writers.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { AwsClients, setAwsClients, runWithStackAwsClients } from '../../../utils/aws-clients.js';
import { describeAwsFailure, verboseAwareText } from '../../../utils/aws-failure-text.js';
import { resolveStateBucketWithDefault } from '../../config-loader.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import {
  type PrincipalUniqueIdResolver,
  parseIamPrincipalArn,
} from '../../../analyzer/drift-principal-normalize.js';
import { CloudControlProvider } from '../../../provisioning/cloud-control-provider.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
  displayIdent,
  ROLE_ARN_MAX_CODE_POINTS,
  displayAwsMessage,
} from '../../../utils/display-safe.js';
import {
  pasteableCommand,
  withheldTargetClause,
  quotedOrDescribed,
  commandHole,
  cdkdRemedy,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import {
  foldRegionOption,
  resolveEffectiveRegion,
  exportInferredRegionForSdk,
  legacyStateBucketFallbackRegion,
  regionShown,
} from '../../region-options.js';
import { isTransientReadFailure } from '../../../provisioning/status-read-again.js';
import { warnOncePerRun } from '../../../utils/log-warning-sink.js';
import {
  type StackDriftReport,
  outcomeExitSignal,
  DriftDetectedError,
  DriftComparisonIncompleteError,
  matchOutcome,
  incompleteRemediationMessage,
} from './outcome.js';
import { DELETED_RESOURCE_REMEDY } from '../../../deployment/deleted-resource-remedy.js';
import { runDriftForStack } from './detect.js';
import { runAccept } from './accept.js';
import { revertAndMarkParents } from './revert.js';
import { writeJsonReport } from './report-json.js';
import {
  stackIdentityLine,
  writeHumanReport,
  reportHeading,
  reportResource,
  reportIdent,
} from './report.js';

export async function driftCommand(
  stacks: string[],
  options: {
    all?: boolean;
    json: boolean;
    stateBucket?: string;
    statePrefix: string;
    region?: string;
    stackRegion?: string;
    profile?: string;
    verbose: boolean;
    yes?: boolean;
    roleArn?: string;
    accept?: boolean;
    revert?: boolean;
    dryRun?: boolean;
    concurrency?: number;
  }
): Promise<void> {
  // Await first, so provider construction stays synchronous once the stack client scope is set.
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
  }

  // Must precede `applyRoleArnIfSet`, which logs at INFO, so stdout stays reserved for the
  // payload.
  if (options.json) {
    reserveStdoutForPayload();
  }

  if (options.accept && options.revert) {
    throw new Error(
      '--accept and --revert are mutually exclusive. ' +
        'Use --accept to update cdkd state from AWS, or --revert to push cdkd state values back into AWS.'
    );
  }

  // Fold `--region` before any AWS call, so no raw spelling reaches a client, ARN or state key.
  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  // Pass the region explicitly: the SDK's own chain never reads AWS_DEFAULT_REGION.
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);
  const stackRegionScopes = new Map<
    string,
    { clients: AwsClients; registry: ProviderRegistry; ccApiFallback: CloudControlProvider }
  >();

  try {
    const region = effectiveRegion.region;
    const bucket = await resolveStateBucketWithDefault(
      options.stateBucket,
      region,
      legacyStateBucketFallbackRegion(effectiveRegion)
    );
    const prefix = options.statePrefix;
    const stateConfig = { bucket, prefix };
    const refusalRecovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket: bucket,
      statePrefix: prefix,
    };

    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      region,
      ...(options.profile && { profile: options.profile }),
    });
    await stateBackend.verifyBucketExists();

    // Reads need stack-region clients: with the command's region, live resources in another region
    // read as deleted.
    const stackRegionScope = (
      scopeRegion: string
    ): { clients: AwsClients; registry: ProviderRegistry; ccApiFallback: CloudControlProvider } => {
      let scope = stackRegionScopes.get(scopeRegion);
      if (scope === undefined) {
        const clients = new AwsClients({
          region: scopeRegion,
          ...(options.profile && { profile: options.profile }),
        });
        scope = runWithStackAwsClients(clients, () => {
          const registry = new ProviderRegistry();
          registerAllProviders(registry, providerClasses);
          registry.setCustomResourceResponseBucket(bucket);
          return { clients, registry, ccApiFallback: new CloudControlProvider() };
        });
        stackRegionScopes.set(scopeRegion, scope);
      }
      return scope;
    };

    const resolvePrincipalUniqueId = createIamPrincipalUniqueIdResolver(awsClients);

    const stateRefs = await stateBackend.listStacks();
    const targetRefs = resolveTargetRefs(stacks, stateRefs, options);
    const crossStackWriters = createCrossStackWriterLoader(stateBackend, stateRefs, {
      customResourceWriters: options.revert === true,
    });
    const selectedKeys = new Set(targetRefs.map(stackRefKey));
    const stateKeys = new Set(stateRefs.map(stackRefKey));
    const nestedChildRecord = (childStackName: string, region: string): NestedChildRecord => {
      const key = stackRefKey({ stackName: childStackName, region });
      if (selectedKeys.has(key)) return 'selected';
      return stateKeys.has(key) ? 'unselected' : 'missing';
    };

    const reports: StackDriftReport[] = [];
    for (const ref of targetRefs) {
      if (!ref.region) {
        // Keep the command on its own line, gated by `plainIdent`: a hostile stack name can
        // execute when pasted or wrap into a fake command line.
        const migrate = pasteableCommand('cdkd deploy', [
          {
            value: ref.stackName,
            hole: 'stack',
            opts: { patternMatched: true, plainIdent: true },
          },
        ]);
        const identity = stackIdentityLine(ref.stackName);
        const clause = withheldTargetClause(migrate, 'stack', 'cdkd deploy');
        throw new Error(
          `A state record for this stack is a legacy one with no region, which drift cannot ` +
            `read. A cdkd write migrates it to the region-scoped layout; re-run drift ` +
            `detection after it.` +
            `\n${identity ?? clause.trimStart()}` +
            `\nMigrate with: ${migrate.command}`
        );
      }
      const stackRegion = ref.region;
      const scope = stackRegionScope(stackRegion);
      const report = await runWithStackAwsClients(scope.clients, () =>
        runDriftForStack(
          ref.stackName,
          stackRegion,
          stateBackend,
          scope.registry,
          scope.ccApiFallback,
          resolvePrincipalUniqueId,
          options.accept || options.revert ? 'refuse' : 'repair',
          nestedChildRecord,
          refusalRecovery,
          crossStackWriters
        )
      );
      reports.push(report);
    }

    if (options.json) {
      writeJsonReport(reports);
    } else {
      writeHumanReport(reports);
    }

    // Use `outcomeExitSignal`, not `kind` checks, so a new outcome variant cannot silently count
    // as clean.
    const signals = reports.flatMap((r) => r.outcomes.map(outcomeExitSignal));
    const drifted = signals.includes('drifted');
    const anyIncomplete = signals.includes('incomplete');

    if (!options.accept && !options.revert) {
      if (drifted) {
        throw new DriftDetectedError();
      }
      // After the drift check on purpose: drift keeps exit 1 even when a comparison was also
      // incomplete.
      if (anyIncomplete) {
        throw new DriftComparisonIncompleteError();
      }
      return;
    }

    const mode = options.accept ? 'accept' : 'revert';
    const refusedDeleted = refuseDeletedForRemediation(reports, mode, logger);
    const anyRefusedDeleted = refusedDeleted.deleted + refusedDeleted.recordMissing > 0;
    const actionable = reports.some((r) =>
      r.outcomes.some((o) =>
        matchOutcome<boolean>(o, {
          drifted: () => true,
          clean: () => false,
          notCompared: () => false,
          unsupported: () => false,
          skipped: () => false,
          deleted: () => false,
        })
      )
    );
    if (!actionable) {
      if (anyRefusedDeleted) {
        if (anyIncomplete) {
          // Drop the last line: it says detection exits 2, but with a deleted resource it exits 1.
          for (const line of incompleteRemediationMessage(reports, mode).slice(0, -1)) {
            logger.info(line);
          }
          logger.info(
            safeMsg`Re-run ${proseQuoted(cdkdRemedy('cdkd drift'))} without --${mode} to see which resources and why — ` +
              `with a deleted resource in the stack, that run exits 1.`
          );
        }
        if (!options.dryRun) throw deletedRefusalError(refusedDeleted, mode);
        return;
      }
      // The exit code stays 0 on this path by design.
      if (anyIncomplete) {
        for (const line of incompleteRemediationMessage(reports, mode)) {
          logger.info(line);
        }
        return;
      }
      logger.info(
        options.accept
          ? 'No drift detected — nothing to accept.'
          : 'No drift detected — nothing to revert.'
      );
      return;
    }

    // `false` is a declined prompt: nothing was attempted, so deleted refusals are not a partial
    // failure.
    let outcome: false | void;
    if (options.accept) {
      outcome = await runAccept(
        reports,
        stackRegionScope,
        stateBackend,
        stateConfig,
        awsClients,
        options
      );
    } else {
      try {
        outcome = await revertAndMarkParents(
          reports,
          stackRegionScope,
          stateBackend,
          stateConfig,
          awsClients,
          options,
          (stackName, stackRegion) => {
            const scope = stackRegionScope(stackRegion);
            return runWithStackAwsClients(scope.clients, () =>
              runDriftForStack(
                stackName,
                stackRegion,
                stateBackend,
                scope.registry,
                scope.ccApiFallback,
                resolvePrincipalUniqueId,
                'refuse',
                nestedChildRecord,
                refusalRecovery,
                crossStackWriters
              )
            );
          }
        );
      } catch (err) {
        if (anyRefusedDeleted && err instanceof PartialFailureError) {
          throw new PartialFailureError(
            `${err.message} ${deletedRefusalError(refusedDeleted, mode).message}`,
            err
          );
        }
        throw err;
      }
    }
    if (anyRefusedDeleted && !options.dryRun && outcome !== false) {
      throw deletedRefusalError(refusedDeleted, mode);
    }
  } finally {
    for (const { clients } of stackRegionScopes.values()) clients.destroy();
    awsClients.destroy();
  }
}

/** Never "accept" a deletion by dropping the record: a later deploy would recreate the resource. */
function refuseDeletedForRemediation(
  reports: StackDriftReport[],
  mode: 'accept' | 'revert',
  logger: Logger
): RefusedDeletedCounts {
  const refused = { deleted: 0, recordMissing: 0 };
  for (const report of reports) {
    for (const outcome of report.outcomes) {
      if (outcome.kind !== 'deleted') continue;
      if (outcome.nestedStackRecordMissing === true) {
        refused.recordMissing += 1;
        logger.warn(
          safeMsg`  ! ${reportHeading(report)} ${reportResource(outcome)}: NOT ` +
            (mode === 'revert' ? 'reverted' : 'accepted') +
            safeMsg` — ${nestedRecordMissingClause(report, outcome)} ${nestedRecordMissingRemedy()}`
        );
        continue;
      }
      logger.warn(
        safeMsg`  ! ${reportHeading(report)} ${reportResource(outcome)}: NOT ` +
          (mode === 'revert'
            ? `reverted — AWS reports this resource no longer exists (deleted outside cdkd), ` +
              `and --revert updates a resource in place: it cannot recreate one.`
            : `accepted — AWS reports this resource no longer exists (deleted outside cdkd), ` +
              `so there is no AWS-current value to write to state.`) +
          safeMsg` ${DELETED_RESOURCE_REMEDY}`
      );
      refused.deleted += 1;
    }
  }
  return refused;
}

interface RefusedDeletedCounts {
  deleted: number;
  recordMissing: number;
}

function deletedRefusalError(
  { deleted, recordMissing }: RefusedDeletedCounts,
  mode: 'accept' | 'revert'
): PartialFailureError {
  const verb = mode === 'accept' ? 'accepted' : 'reverted';
  const parts = [
    ...(deleted > 0 ? [`${deleted} resource(s) deleted outside cdkd`] : []),
    ...(recordMissing > 0 ? [`${recordMissing} nested stack(s) whose state record is gone`] : []),
  ];
  return new PartialFailureError(`${parts.join(' and ')} were not ${verb}; each is named above.`);
}

/**
 * Do not lead with deleting: after a part-way import the resources are live in CloudFormation and
 * the fix is re-running the import.
 */
const nestedRecordMissingRemedy = (): string =>
  `If the parent was imported with ${proseQuoted(cdkdRemedy('cdkd import', '--migrate-from-cloudformation'))} and that ` +
  `import stopped part-way, its nested stacks were not recorded yet: re-run that import ` +
  `with --force, which rebuilds the parent record from the stack and then records them. ` +
  `Otherwise the resources the nested stack held are no longer tracked by cdkd and may ` +
  `still exist in AWS, and recreating it can collide with them. A deploy that does not ` +
  `change the nested stack will not recreate it: to recreate it, remove it from the CDK ` +
  `app and deploy, then restore it and deploy again; if it is meant to be gone, the ` +
  `first of those deploys is enough.`;

export function nestedRecordMissingClause(
  report: StackDriftReport,
  outcome: { logicalId: string }
): string {
  return safeMsg`its nested stack's own state record ${reportIdent(
    nestedChildStackName(report.stackName, outcome.logicalId),
    STACK_REF_MAX_CODE_POINTS
  )} is not in state.`;
}

export function nestedChildStackName(parentStackName: string, logicalId: string): string {
  return `${parentStackName}~${logicalId}`;
}

export type NestedChildRecord = 'selected' | 'unselected' | 'missing';

function stackRefKey(ref: StackStateRef): string {
  return producerRecordKey(ref.stackName, ref.region ?? '');
}

function isNestedDescendantOf(ref: StackStateRef, ancestor: StackStateRef): boolean {
  return (
    ancestor.region !== undefined &&
    ref.region === ancestor.region &&
    ref.stackName.startsWith(`${ancestor.stackName}~`)
  );
}

function compareNestedStackNames(a: string, b: string): number {
  const as = a.split('~');
  const bs = b.split('~');
  for (let i = 0; i < Math.min(as.length, bs.length); i++) {
    // Code-unit order, not `localeCompare`: block order must not depend on the host locale.
    if (as[i]! !== bs[i]!) return as[i]! < bs[i]! ? -1 : 1;
  }
  return as.length - bs.length;
}

function withNestedDescendants(
  selected: StackStateRef[],
  stateRefs: StackStateRef[]
): StackStateRef[] {
  const out: StackStateRef[] = [];
  const seen = new Set<string>();
  const add = (ref: StackStateRef): void => {
    const key = stackRefKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  for (const ref of selected) {
    add(ref);
    stateRefs
      .filter((r) => isNestedDescendantOf(r, ref))
      .sort((a, b) => compareNestedStackNames(a.stackName, b.stackName))
      .forEach(add);
  }
  return out;
}

function resolveTargetRefs(
  stacks: string[],
  stateRefs: StackStateRef[],
  options: { all?: boolean; stackRegion?: string }
): StackStateRef[] {
  if (options.all) {
    if (stateRefs.length === 0) {
      throw new Error('No stacks found in state bucket.');
    }
    if (options.stackRegion) {
      return stateRefs.filter((r) => r.region === options.stackRegion);
    }
    return stateRefs;
  }

  if (stacks.length === 0) {
    const candidates = options.stackRegion
      ? stateRefs.filter((r) => r.region === options.stackRegion)
      : stateRefs;
    if (candidates.length === 0) {
      throw new Error(
        `No stacks found in state bucket. Run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} first, or pass --all explicitly.`
      );
    }
    const roots = candidates.filter(
      (r) => !candidates.some((a) => a !== r && isNestedDescendantOf(r, a))
    );
    if (roots.length === 1) {
      return withNestedDescendants([roots[0]!], candidates);
    }
    const listing = roots
      .map((r) => `${r.stackName}${r.region ? ` (${r.region})` : ''}`)
      .join(', ');
    throw new Error(
      `Multiple stacks found in state: ${listing}. Specify stack name(s) or use --all.`
    );
  }

  const out: StackStateRef[] = [];
  for (const stackName of stacks) {
    const matches = stateRefs.filter((r) => r.stackName === stackName);
    if (matches.length === 0) {
      throw new Error(
        `No state found for stack '${stackName}'. Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
      );
    }
    if (options.stackRegion) {
      const ref = matches.find((r) => r.region === options.stackRegion);
      if (!ref) {
        const seen = matches.map((r) => r.region ?? '(legacy)').join(', ');
        throw new Error(
          `No state found for stack '${stackName}' in region '${options.stackRegion}'. ` +
            `Available regions: ${seen}.`
        );
      }
      out.push(ref);
      continue;
    }
    if (matches.length === 1) {
      out.push(matches[0]!);
      continue;
    }
    // The message names `--stack-region`: show names and regions only when plain, and quote the
    // hole.
    const regions = matches
      .map((r) => (r.region === undefined ? '(legacy)' : regionShown(r.region)))
      .join(', ');
    throw new Error(
      `Stack ${quotedOrDescribed(stackName, 'stack name')} has state in multiple regions: ${regions}. ` +
        `Re-run with --stack-region ${commandHole('region')} to disambiguate.`
    );
  }
  return withNestedDescendants(out, stateRefs);
}

/**
 * Cache failures too, except throttles. The returned ARN must match: GetRole/GetUser take a name,
 * so another account or path would falsely match.
 */
function createIamPrincipalUniqueIdResolver(awsClients: AwsClients): PrincipalUniqueIdResolver {
  const cache = new Map<string, string | undefined>();
  let warnedOnDenied = false;
  let warnedOnOtherEntity = false;
  return async (arn: string): Promise<string | undefined> => {
    if (cache.has(arn)) return cache.get(arn);
    let uniqueId: string | undefined;
    const principal = parseIamPrincipalArn(arn);
    if (principal) {
      try {
        let entityArn: string | undefined;
        let entityId: string | undefined;
        if (principal.kind === 'role') {
          const role = (await awsClients.iam.send(new GetRoleCommand({ RoleName: principal.name })))
            .Role;
          entityArn = role?.Arn;
          entityId = role?.RoleId;
        } else {
          const user = (await awsClients.iam.send(new GetUserCommand({ UserName: principal.name })))
            .User;
          entityArn = user?.Arn;
          entityId = user?.UserId;
        }
        // Compare case-sensitively: IAM resolves policy principal ARNs that way, though
        // GetRole/GetUser find names case-insensitively.
        if (entityArn !== undefined && entityArn === arn) {
          uniqueId = entityId;
        } else {
          // Warn once and name no principal: the ARN is untrusted policy text.
          if (!warnedOnOtherEntity) {
            warnedOnOtherEntity = true;
            warnOncePerRun(
              getLogger(),
              `A resource policy principal ARN names another account or IAM path, or spells the ` +
                `name or path in another case, so its unique ` +
                `id (AROA…/AIDA…) cannot be matched to it; a ` +
                `difference between the two spellings may be reported as drift. If the principal is the ` +
                `intended one, drift with --accept records the ARN form and clears ` +
                safeMsg`it${verboseAwareText(
                  '; re-run with --verbose to see which principal',
                  ' (the principal is named in the debug output)'
                )}.`
            );
          }
          // `arn` and `entityArn` are untrusted text: sanitize both before printing.
          getLogger().debug(
            `Principal ${displayIdent(arn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })} resolved to ${
              entityArn === undefined
                ? 'no entity'
                : displayIdent(entityArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })
            } — ` +
              `same name in this account, under another IAM path or in another case; ` +
              `leaving the policy principal comparison untouched.`
          );
        }
      } catch (error) {
        const message = describeAwsFailure(error).detail;
        // Classify by error name: IAM's `NoSuchEntity` message embeds the role name, which may
        // contain "AccessDenied".
        const name = error instanceof Error ? error.name : '';
        const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
          ?.httpStatusCode;
        const denied = /^AccessDenied|^NotAuthorized/i.test(name) || status === 403;
        if (!warnedOnDenied && denied) {
          warnedOnDenied = true;
          // The AWS message names the caller ARN and account id: keep it at debug.
          warnOncePerRun(
            getLogger(),
            `Cannot read IAM principals (${name || 'access denied'}). A resource policy whose ` +
              `principal AWS rendered as a unique id (AROA…/AIDA…) may therefore report drift ` +
              `that is only a spelling difference; grant iam:GetRole / iam:GetUser to resolve ` +
              safeMsg`it${verboseAwareText(', or re-run with --verbose for the full error', ' (the full error is in the debug output)')}.`
          );
        }
        // Sanitize the message too: it can embed the role name.
        getLogger().debug(
          `Could not resolve the unique id of principal ${displayIdent(arn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })} (${displayAwsMessage(message)}); ` +
            `leaving the policy principal comparison untouched.`
        );
        // Never cache a passing failure: later resources would drift, and `--revert` would push the
        // `AROA…` form, which S3 rejects.
        if (isTransientReadFailure(error)) return undefined;
      }
    }
    cache.set(arn, uniqueId);
    return uniqueId;
  };
}
