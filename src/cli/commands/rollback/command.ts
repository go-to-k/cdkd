import { CrossPrefixGuard } from '../../../state/stack-registry.js';
import {
  cdkdRemedy,
  pasteableCommand,
  plainOrDescribed,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { getLogger } from '../../../utils/logger.js';
import { AwsClients, runWithStackAwsClients, setAwsClients } from '../../../utils/aws-clients.js';
import {
  AppStackRecords,
  savedStackRefs,
  withAppStackRecords,
} from '../../../deployment/app-stack-records.js';
import { loadProviderClasses } from '../../../provisioning/register-providers.js';
import { dropFailedJournalEntry, refuseDropFailedConflicts } from '../rollback-drop-failed.js';
import { setupStateBackend, resolveSingleRegion } from '../state.js';
import type { StackStateRef } from '../../../state/s3-state-backend.js';
import { isPasteableIdent, safeMsg } from '../../../utils/display-safe.js';
import { type RollbackOptions, findJournalCandidates } from './options.js';
import { runRollbackReplay } from './replay.js';

export async function rollbackCommand(
  stackArg: string | undefined,
  options: RollbackOptions
): Promise<void> {
  // Await before the stack client scope and globals are set, so provider construction stays
  // synchronous.
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
    process.env['CDKD_NO_LIVE'] = '1';
  }
  if (options.dropFailed !== undefined) refuseDropFailedConflicts(options);

  const setup = await setupStateBackend(options);
  const skipConfirmation = options.force === true || options.yes === true;
  let stackAwsClients: AwsClients | undefined;

  try {
    let ref: StackStateRef;
    if (stackArg) {
      const refs = await setup.stateBackend.listStacks();
      ref = resolveSingleRegion(stackArg, refs, options.stackRegion);
    } else {
      const candidates = await findJournalCandidates(setup.stateBackend, setup.prefix);
      const inRegion = options.stackRegion
        ? candidates.filter((c) => c.region === options.stackRegion)
        : candidates;
      const scoped = inRegion.filter((c) => {
        const cut = c.stackName.lastIndexOf('~');
        if (cut <= 0) return true;
        const parent = c.stackName.slice(0, cut);
        return !inRegion.some((p) => p.stackName === parent && p.region === c.region);
      });
      if (scoped.length === 0) {
        logger.info(
          'Nothing to roll back — no stack has a rollback journal. ' +
            safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to (re)deploy, or ${proseQuoted(cdkdRemedy('cdkd destroy'))} to clean up.`
        );
        return;
      }
      if (scoped.length > 1) {
        // Journal S3 keys are untrusted: name only plain identifiers, or padding can wrap into a
        // forged labelled row.
        const list = scoped
          .map(
            (c) =>
              `  - ${plainOrDescribed(c.stackName, 'stack name')} ` +
              `(${plainOrDescribed(c.region ?? '', 'region')})`
          )
          .join('\n');
        const described = scoped.some(
          (c) => !isPasteableIdent(c.stackName) || !isPasteableIdent(c.region ?? '')
        )
          ? `A row whose stack name or region is not a plain identifier is described, not named; ` +
            `list the records as stored with ${proseQuoted(cdkdRemedy('cdkd state list', '--long'))}.\n`
          : '';
        throw new Error(
          `Multiple stacks have a rollback journal. Pick one:\n${list}\n` +
            described +
            `Re-run ${pasteableCommand('cdkd rollback', [{ hole: 'stack' }]).command} (add --stack-region if the same name spans regions).`
        );
      }
      ref = scoped[0]!;
    }
    const stackName = ref.stackName;
    const region = ref.region ?? (await setup.regionFor(ref.stackName));

    if (options.dropFailed !== undefined) {
      await dropFailedJournalEntry({
        stateBackend: setup.stateBackend,
        lockManager: setup.lockManager,
        stackName,
        region,
        logicalId: options.dropFailed,
        skipConfirmation,
        logger,
      });
      return;
    }

    // Never rejects. Await it under the lock, before the plan, prompt and any replay: replay could
    // delete another deployment's resource.
    const crossPrefixScan = new CrossPrefixGuard(setup.stateBackend).full(stackName, region);

    // Snapshot and delete must use the stack's region (wrong-region snapshot 404s as "source
    // gone"). Always build: SDK-chain region can differ from the label.
    stackAwsClients = new AwsClients({
      region,
      ...(options.profile && { profile: options.profile }),
    });
    setAwsClients(stackAwsClients);
    const finalSnapshotClients = stackAwsClients;

    // Build the registry and replay inside the stack AWS scope: providers with their own SDK
    // client read ambientRegion() at construction.
    const appStackRecords = new AppStackRecords(
      async () => savedStackRefs(await setup.stateBackend.listStacks()),
      setup.stateBackend
    );
    await runWithStackAwsClients(stackAwsClients, () =>
      withAppStackRecords(appStackRecords, () =>
        runRollbackReplay({
          providerClasses,
          setup,
          options,
          logger,
          stackName,
          region,
          crossPrefixScan,
          finalSnapshotClients,
          skipConfirmation,
        })
      )
    );
  } finally {
    // Restore the global client set BEFORE destroying ours, so no later consumer reaches a
    // destroyed client.
    if (stackAwsClients) {
      setAwsClients(setup.awsClients);
      stackAwsClients.destroy();
    }
    setup.dispose();
  }
}
