import { createCrossStackWriterLoader } from '../../../deployment/cross-stack-writers.js';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  withheldTargetClause,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { Command } from 'commander';
import { commonOptions, regionOption, stateOptions } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { confirmOrRefuse } from '../confirm-prompt.js';
import { PartialFailureError, withErrorHandling } from '../../../utils/error-handler.js';
import { type StackStateRef } from '../../../state/s3-state-backend.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { type LockRecoveryContext } from '../../../state/lock-contention-message.js';
import {
  refuseMalformedResourceEntries,
  refuseMalformedState,
} from '../../../state/malformed-resources-bag.js';
import { AwsClients, runWithStackAwsClients } from '../../../utils/aws-clients.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import { collectAcceptRefused, readAcceptRefusedTemplate } from '../state-refresh-observed.js';
import {
  describedStackRef,
  legacyRecordSubject,
  stateListPointer,
  refIsDescribed,
  resolveSingleRegion,
} from './refs.js';
import { setupStateBackend, stackRegionOption } from './setup.js';
import { type AcceptRefusedRequest, refreshObservedForStack } from './refresh-observed-stack.js';

const STACK_HOLE = 'stack';

async function stateRefreshObservedCommand(
  stackArgs: string[],
  options: {
    all?: boolean;
    yes?: boolean;
    dryRun?: boolean;
    acceptRefused?: string[];
    template?: string;
    stateBucket?: string;
    statePrefix: string;
    region?: string;
    stackRegion?: string;
    profile?: string;
    roleArn?: string;
    verbose: boolean;
  }
): Promise<void> {
  // Await first, so provider construction stays synchronous once the stack client scope and
  // globals are set.
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  let accept: AcceptRefusedRequest | undefined;
  if (options.acceptRefused !== undefined) {
    if (options.acceptRefused.length !== 1) {
      throw new Error('--accept-refused takes exactly one logical id per run.');
    }
    if (options.all || stackArgs.length !== 1) {
      throw new Error(
        '--accept-refused applies to one resource of ONE stack: pass a single stack name, not --all.'
      );
    }
    if (options.template === undefined) {
      throw new Error(
        '--accept-refused requires --template <file>: the synthesized template this stack was last deployed from.'
      );
    }
    accept = {
      logicalId: options.acceptRefused[0]!,
      template: readAcceptRefusedTemplate(options.template),
      yes: options.yes ?? false,
    };
  } else if (options.template !== undefined) {
    throw new Error('--template is used only with --accept-refused.');
  }

  if (!options.all && stackArgs.length === 0) {
    throw new Error(
      `Stack name is required. Usage: cdkd state refresh-observed ${commandHole('stacks...')} | --all`
    );
  }

  const setup = await setupStateBackend(options);
  // Providers take clients at construction: build per stack region, or a not-found answer falsely
  // reads as deleted.
  const stackRegionScopes = new Map<string, { clients: AwsClients; registry: ProviderRegistry }>();
  const stackRegionScope = (
    scopeRegion: string
  ): { clients: AwsClients; registry: ProviderRegistry } => {
    let scope = stackRegionScopes.get(scopeRegion);
    if (scope === undefined) {
      const clients = new AwsClients({
        region: scopeRegion,
        ...(options.profile && { profile: options.profile }),
      });
      const registry = runWithStackAwsClients(clients, () => {
        const scoped = new ProviderRegistry();
        registerAllProviders(scoped, providerClasses);
        scoped.setCustomResourceResponseBucket(setup.bucket);
        return scoped;
      });
      scope = { clients, registry };
      stackRegionScopes.set(scopeRegion, scope);
    }
    return scope;
  };

  try {
    const stateRefs = await setup.stateBackend.listStacks();
    let targets: StackStateRef[];

    if (options.all) {
      targets = options.stackRegion
        ? stateRefs.filter((r) => r.region === options.stackRegion)
        : stateRefs;
      if (targets.length === 0) {
        logger.info('No stacks found in state');
        return;
      }
    } else {
      targets = stackArgs.map((stackName) =>
        resolveSingleRegion(stackName, stateRefs, options.stackRegion)
      );
    }

    const regionScoped = targets.flatMap((target) =>
      target.region ? [{ stackName: target.stackName, region: target.region }] : []
    );

    // Check every target's shape before any prompt, lock or save; the per-stack refusal stays, as
    // records can change.
    const lockRecovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket: setup.bucket,
      statePrefix: options.statePrefix,
    };
    if (regionScoped.length > 1) {
      for (const target of regionScoped) {
        const loaded = await setup.stateBackend.getState(target.stackName, target.region);
        if (!loaded) continue;
        refuseMalformedState(loaded.state, target.stackName, target.region, lockRecovery);
        refuseMalformedResourceEntries(loaded.state, target.stackName, target.region, lockRecovery);
      }
    }

    if (!options.yes && !options.dryRun && accept === undefined) {
      const targetList = targets.map(describedStackRef).join(', ');
      if (targets.some(refIsDescribed)) logger.info(stateListPointer());
      const ok = await confirmRefresh(
        `Refresh observedProperties for ${targets.length} stack(s) (${targetList})?`
      );
      if (!ok) {
        logger.info('Aborted.');
        return;
      }
    }

    // Refuse legacy region-less records before any stack is saved, but after the prompt so it
    // names every target.
    for (const target of targets) {
      if (!target.region) {
        // The name is untrusted S3 key text beside a pasteable line: show it, in prose or command,
        // only if isPasteableIdent.
        const migrate = pasteableCommand('cdkd deploy', [
          {
            value: target.stackName,
            hole: STACK_HOLE,
            opts: { patternMatched: true, plainIdent: true },
          },
        ]);
        throw new Error(
          `${legacyRecordSubject(target.stackName)} has only a legacy state record without a region. Migrate it to ` +
            `the region-scoped layout with any cdkd write, then re-run refresh-observed.` +
            withheldTargetClause(migrate, STACK_HOLE, 'cdkd deploy') +
            `\nMigrate with: ${migrate.command}`
        );
      }
    }
    let totalRefreshed = 0;
    let totalUnsupported = 0;
    let totalFailed = 0;
    let totalNotFound = 0;
    let totalRefusedBaseline = 0;
    let totalRefusedSticky = 0;

    const loadOtherStacks = createCrossStackWriterLoader(setup.stateBackend, stateRefs);
    for (const target of regionScoped) {
      const targetRegion = target.region;
      const scope = stackRegionScope(targetRegion);
      const counts = await runWithStackAwsClients(scope.clients, () =>
        refreshObservedForStack(
          target.stackName,
          targetRegion,
          setup.stateBackend,
          setup.lockManager,
          scope.registry,
          {
            dryRun: options.dryRun ?? false,
            logger,
            lockRecovery,
            loadOtherStacks,
            ...(accept && { accept }),
          }
        )
      );
      totalRefreshed += counts.refreshed;
      totalUnsupported += counts.unsupported;
      totalFailed += counts.failed;
      totalNotFound += counts.notFound;
      totalRefusedBaseline += counts.refusedBaseline;
      totalRefusedSticky += counts.refusedSticky;
    }

    const summary = options.dryRun
      ? `Plan: ${totalRefreshed} resource(s) would be refreshed, ${totalUnsupported} unsupported, ${totalFailed} would fail (--dry-run, no state was written)`
      : `Done: ${totalRefreshed} resource(s) refreshed, ${totalUnsupported} unsupported, ${totalFailed} failed` +
        (totalNotFound > 0 ? `, ${totalNotFound} not found in AWS` : '');
    logger.info(safeMsg`\n${summary}`);

    if (totalRefusedBaseline > 0) {
      const head =
        safeMsg`${totalRefusedBaseline} resource(s) ${options.dryRun ? 'would NOT be refreshed' : 'were NOT refreshed'}: ` +
        `a 'cdkd import' run refused to capture their ` +
        `observed-properties baseline, because their recorded properties can no longer position the secret ` +
        `redaction — refreshing against those properties could persist a resolved secret into state.json in ` +
        `plaintext. `;
      const remedy =
        totalRefusedSticky === 0
          ? `A deploy that actually CHANGES one of them restores its baseline — a NO_CHANGE deploy ` +
            `does not, and re-running this command will refuse them again. `
          : `Re-running this command will refuse them again, and a NO_CHANGE deploy does not clear them. ` +
            safeMsg`${totalRefusedSticky} of them may keep the refusal even through a deploy that changes ` +
            `them, because it was recorded over a template parameter whose deployed value cdkd could not ` +
            `prove, or with no reason this cdkd recognizes — 'cdkd state show' names each one's ` +
            `remedy. ` +
            (totalRefusedSticky < totalRefusedBaseline
              ? `For the rest, a deploy that actually CHANGES one restores its baseline. `
              : '');
      logger.warn(
        safeMsg`${head}${remedy}Drift compares against their recorded properties until then.`
      );
    }

    if (totalFailed > 0 || totalNotFound > 0) {
      const parts: string[] = [];
      if (totalFailed > 0) {
        parts.push(
          `${totalFailed} per-resource readback failure(s); re-run ${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))} to retry them.`
        );
      }
      if (totalNotFound > 0) {
        parts.push(
          `${totalNotFound} resource(s) not found in AWS (deleted outside cdkd); a retry will not ` +
            `change that, and 'cdkd drift' reports them as deleted.`
        );
      }
      throw new PartialFailureError(
        `Refresh completed with ${parts.join(' ')} ` +
          `Affected resources keep their previous observedProperties (or no observedProperties at all).`
      );
    }
  } finally {
    for (const { clients } of stackRegionScopes.values()) clients.destroy();
    setup.dispose();
  }
}

export async function confirmRefresh(prompt: string): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    refusal:
      'The cdkd state refresh-observed confirmation prompt cannot run in a ' +
      'non-interactive environment. Pass -y / --yes to confirm the refresh, or run ' +
      'the command from a real terminal.',
  });
}

export function createStateRefreshObservedCommand(): Command {
  const cmd = new Command('refresh-observed')
    .description(
      'Refresh observedProperties for every resource in a stack by ' +
        'calling provider.readCurrentState — populates the drift baseline ' +
        'for stacks deployed before state schema v3, without redeploying. ' +
        'Run cdkd scrub first on state written by a pre-GHSA binary: the ' +
        'readback is redacted by POSITION against the record, so a record ' +
        'whose own properties still hold plaintext has nothing to redact from.'
    )
    .argument('[stacks...]', 'Stack name(s) to refresh (physical CloudFormation names)')
    .option('--all', 'Refresh every stack in the state bucket', false)
    .option('--dry-run', 'Print the per-stack refresh count without writing state', false)
    .option(
      '--accept-refused <logicalId>',
      'Clear the observed-baseline refusal on ONE resource and capture its baseline, asserting ' +
        'that AWS holds no secret the template does not spell as a dynamic reference. ' +
        'Requires --template and a single stack; prompts unless -y / --yes',
      collectAcceptRefused
    )
    .option(
      '--template <file>',
      'With --accept-refused: the synthesized template (JSON or YAML) this stack was last deployed from'
    )
    .addOption(stackRegionOption())
    .action(withErrorHandling(stateRefreshObservedCommand));

  [...commonOptions, ...stateOptions].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
