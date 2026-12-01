import { DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { type AwsClients } from '../../../utils/aws-clients.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayAwsMessage, safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { awsStackNameArg, phase2RetryCommand } from './command-helpers.js';
import { ExportInterruptedError } from './interrupt-put-back.js';
import { type RecreateBeforePhase2Entry } from './plan-types.js';
import { preDeleteManualCommands } from './pre-delete.js';
import {
  bucketRulesBeforeRerunLines,
  bucketRulesNotPutBackText,
  bucketsHoldPrefix,
  bucketRulesPutBackText,
  putBackBucketNotificationRules,
  releasedRulesLabel,
  type BucketNotificationRelease,
} from './bucket-notification-release.js';
import {
  isPreDeletedResourcePolicy,
  isReleasedBucketNotificationRules,
  restorePreDeletedPolicies,
  waitForStackToSettle,
  type PreDeleteJournal,
  type PreDeleteJournalEntry,
  type PreDeletedPolicy,
} from './pre-delete-restore.js';
import { plainOrNotShown, quotedOrNotShown, recordValueOrNotShown } from './render.js';

// `recordValueOrNotShown`: both names come from the state record, and the
// message ends in commands to paste.
const attachment = (e: PreDeleteJournalEntry): string =>
  isReleasedBucketNotificationRules(e)
    ? releasedRulesLabel(e)
    : isPreDeletedResourcePolicy(e)
      ? `the policy of ${e.kind} ${recordValueOrNotShown(e.target)}`
      : `${recordValueOrNotShown(e.policyName)} on ${e.kind} ${recordValueOrNotShown(e.principal)}`;

/** The stack's `StackId`, or `undefined` when it cannot be read. */
async function cfnStackId(stack: {
  cfnClient: AwsClients['cloudFormation'];
  cfnStackName: string;
}): Promise<string | undefined> {
  try {
    const out = await stack.cfnClient.send(
      new DescribeStacksCommand({ StackName: stack.cfnStackName })
    );
    const id = out.Stacks?.[0]?.StackId;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** What {@link putBackPreDeleted} did, and the lines the failure message carries about it. */
export interface PutBackResult {
  /** Each line ends in a newline; '' when nothing was removed. */
  text: string;
  /** How many policy attachments are back, which phase 2 must find deleted again. */
  restored: number;
  /** CloudFormation reports `UPDATE_COMPLETE` once settled: phase 2 did complete. */
  phase2Completed?: true;
  /** With `phase2Completed`: the lines about bucket rules put back after all ('' when none). */
  bucketNote?: string;
}

/**
 * Put back what the export's pre-delete removed, after a later step failed
 * (go-to-k/cdkd#7435), and return the lines the failure message carries about
 * it ('' when nothing was removed). Each line ends in a newline.
 *
 * With `stack`, a phase-2 UPDATE was submitted: the put-back waits until
 * CloudFormation stops working on the stack, because its rollback deletes the
 * policies it created under the same names. A stack that does not settle, or
 * that phase 2 left `UPDATE_COMPLETE` after all, is not written to.
 */
export async function putBackPreDeleted(args: {
  journal: PreDeleteJournal;
  recreate: readonly RecreateBeforePhase2Entry[];
  stack?: {
    cfnClient: AwsClients['cloudFormation'];
    cfnStackName: string;
    settle?: Parameters<typeof waitForStackToSettle>[2];
  };
  restore?: typeof restorePreDeletedPolicies;
  restoreBucketRules?: typeof putBackBucketNotificationRules;
}): Promise<PutBackResult> {
  // go-to-k/cdkd#7491: a bucket's notification rules were taken off before
  // phase 2, so they go back whether or not it was submitted.
  const bucketRules = args.journal.filter(isReleasedBucketNotificationRules);
  const policies = args.journal.filter(
    (e): e is PreDeletedPolicy => !isReleasedBucketNotificationRules(e)
  );
  // go-to-k/cdkd#7437: before phase 2 (no `stack`) a queue's or topic's
  // policy was only read, never changed, so there is nothing to put back.
  const journal = args.stack ? policies : policies.filter((e) => !isPreDeletedResourcePolicy(e));
  if (journal.length === 0 && bucketRules.length === 0) return { text: '', restored: 0 };
  const logger = getLogger();
  const all = journal.map(attachment).join(', ');
  // go-to-k/cdkd#7437: a journal holding a queue / topic policy is worded for
  // both kinds; an inline-policy-only one keeps the IAM wording.
  const iamOnly = !journal.some(isPreDeletedResourcePolicy);
  const noun = iamOnly ? 'inline policy attachment(s)' : 'policy(ies)';
  const kinds = [
    ...(journal.some((e) => !isPreDeletedResourcePolicy(e)) ? ['principals'] : []),
    ...(journal.some((e) => e.kind === 'queue') ? ['queues'] : []),
    ...(journal.some((e) => e.kind === 'topic') ? ['topics'] : []),
  ];
  const holders =
    kinds.length > 1
      ? `${kinds.slice(0, -1).join(', ')} and ${kinds[kinds.length - 1]}`
      : (kinds[0] ?? '');
  const reattach = iamOnly ? 're-attach' : 'put back';
  const reattached = iamOnly ? 're-attached' : 'put back';
  // A queue / topic policy is not deleted before phase 2 (its CREATE
  // overwrites it); a failed phase 2's rollback is what removes it.
  const hasInline = journal.some((e) => !isPreDeletedResourcePolicy(e));
  const hasResource = journal.some(isPreDeletedResourcePolicy);
  const beforeRerun = !hasResource
    ? 'Phase 2 re-CREATEs them, so delete them again right before re-running it by hand (the commands are below).'
    : !hasInline
      ? "Phase 2's CREATE replaces a queue's or topic's policy in place, so nothing needs deleting before re-running it by hand."
      : "Phase 2 re-CREATEs them: delete the inline policies again right before re-running it by hand (the commands are below); a queue's or topic's policy needs no delete.";
  const what = [
    ...(journal.length > 0 ? [`the ${journal.length} ${noun}`] : []),
    ...(bucketRules.length > 0
      ? [`the notification rules of ${bucketRules.length} bucket(s)`]
      : []),
  ].join(' and ');
  let status: string | undefined;
  if (args.stack) {
    logger.info(
      safeMsg`Waiting for CloudFormation to finish with ${quotedOrNotShown(args.stack.cfnStackName)} ` +
        safeMsg`before putting back ${what} the export removed...`
    );
    status = await waitForStackToSettle(
      args.stack.cfnClient,
      args.stack.cfnStackName,
      args.stack.settle
    );
    if (status === undefined) {
      return {
        restored: 0,
        text:
          (journal.length === 0
            ? ''
            : `  - cdkd did NOT put back the ${journal.length} ${noun} ${iamOnly ? 'it removed before phase 2' : 'phase 2 replaced'} ` +
              `(${all}): CloudFormation was still changing the stack (or it could not ` +
              `be read) when cdkd stopped waiting, and its rollback would remove them again. Those ` +
              `${holders} ${iamOnly ? 'are' : 'may be'} WITHOUT the policies now. Once the stack is no longer *_IN_PROGRESS, ` +
              `${reattach} each one from the PolicyDocument cdkd state records for it (cdkd state is ` +
              `unchanged), or finish phase 2 by hand.\n`) +
          (bucketRules.length > 0 ? bucketRulesNotPutBackText(bucketRules) : ''),
      };
    }
    // go-to-k/cdkd#7491: a nested stack reads UPDATE_COMPLETE from its closing
    // flip whether or not phase 2 ran, so the buckets decide: a rule under the
    // stack's StackId on each is phase 2's; a bucket without one means phase 2
    // did not run, and everything goes back as after a failure.
    let bucketNote = '';
    let ranAfterAll = status === 'UPDATE_COMPLETE';
    if (ranAfterAll && bucketRules.length > 0) {
      const stackId = await cfnStackId(args.stack);
      const held =
        stackId === undefined ? undefined : await bucketsHoldPrefix(bucketRules, `${stackId}-`);
      if (held === false) ranAfterAll = false;
      if (held === undefined) bucketNote = bucketRulesNotPutBackText(bucketRules);
    }
    if (ranAfterAll) {
      return {
        restored: 0,
        phase2Completed: true,
        bucketNote,
        text:
          `  - CloudFormation reports the stack UPDATE_COMPLETE: phase 2 completed after all, so ` +
          `${journal.length > 0 ? 'the policies it created are attached' : 'the rules it wrote are on their buckets'}` +
          `${journal.length > 0 && bucketRules.length > 0 ? ' and the rules it wrote are on their buckets' : ''}; ` +
          `cdkd did not write its own copies.\n` +
          bucketNote,
      };
    }
  }
  logger.info(safeMsg`Putting back ${what} the export removed...`);
  const outcome =
    journal.length > 0
      ? await (args.restore ?? restorePreDeletedPolicies)(journal)
      : { restored: [], failed: [] };
  let text = '';
  if (outcome.restored.length > 0) {
    text +=
      `  - cdkd put back the ${outcome.restored.length} ${noun} ${iamOnly ? 'it removed or was removing' : 'the export removed'} ` +
      `(${outcome.restored.map(attachment).join(', ')}), so those ${holders} keep their ` +
      `permissions. ${beforeRerun}\n`;
    if (status === 'UPDATE_ROLLBACK_FAILED') {
      text +=
        '    The stack is UPDATE_ROLLBACK_FAILED: a continue-update-rollback deletes the ' +
        `policies CloudFormation created, ${iamOnly ? 'under these same names' : `on these same ${holders}`}, ` +
        'so check them again after it.\n';
    }
  }
  if (outcome.failed.length > 0) {
    text +=
      `  - cdkd could NOT put back ${outcome.failed
        .map((f) => `${attachment(f.entry)} (${displayAwsMessage(f.reason)})`)
        .join(', ')}. Those ${holders} are WITHOUT the policy until it is ${reattached} from the ` +
      `PolicyDocument cdkd state records for it (cdkd state is unchanged).\n`;
  }
  if (bucketRules.length > 0) {
    text += bucketRulesPutBackText(
      await (args.restoreBucketRules ?? putBackBucketNotificationRules)(bucketRules)
    );
  }
  return { text, restored: outcome.restored.length };
}

/**
 * The single-stack export's error for a failed pre-delete: phase 1 succeeded,
 * and the policies removed before the failing one have been put back.
 */
export function preDeleteFailureError(args: {
  entry: RecreateBeforePhase2Entry;
  err: unknown;
  cfnStackName: string;
  recreate: readonly RecreateBeforePhase2Entry[];
  putBack: PutBackResult;
  orphan: { note: string; command: string };
  /** go-to-k/cdkd#7491: the bucket rules a by-hand phase 2 needs off first. */
  releases?: readonly BucketNotificationRelease[];
}): Error {
  const { entry, recreate, orphan } = args;
  const msg = describeAwsFailure(args.err).detail;
  const hasInlinePolicy = recreate.some((r) => r.resourceType === 'AWS::IAM::Policy');
  return new Error(
    `Phase 1 (IMPORT) succeeded; pre-delete of ${plainOrNotShown(entry.logicalId)} ` +
      `(${plainOrNotShown(entry.resourceType)}, physicalId: ${recordValueOrNotShown(displayPhysicalId(entry.resourceType, entry.physicalId))}) failed: ` +
      `${displayAwsMessage(msg)}\n\n` +
      `The CloudFormation stack ${quotedOrNotShown(args.cfnStackName)} contains the phase-1 imports ` +
      `but the IMPORT-unsupported resources (${recreate.length} total) ` +
      `still exist in AWS unmanaged. cdkd state is UNCHANGED. Re-running ` +
      `\`cdkd export\` does NOT work — the existing-stack check rejects it.\n` +
      args.putBack.text +
      `To recover manually:\n` +
      `  1. Fix the failure cause (typically IAM permissions for the underlying ` +
      `AWS API — iam:Delete{Role,User,Group}Policy for an inline policy, sqs:GetQueueAttributes or ` +
      `sns:GetTopicAttributes to read a queue or topic policy).\n` +
      (hasInlinePolicy
        ? (recreate.every((r) => r.resourceType === 'AWS::IAM::Policy')
            ? `  2. Delete the AWS-side IMPORT-unsupported resources by hand:\n`
            : `  2. Delete the inline IAM policies by hand (a queue's or topic's policy needs no ` +
              `delete: phase 2's CREATE replaces it):\n`) +
          preDeleteManualCommands(recreate)
            .map((line) => `       ${line}\n`)
            .join('') +
          `     (one per entry in the pre-delete list logged above).\n` +
          `  3. Right after, run the phase-2 UPDATE manually with the full synth template:\n`
        : `  2. Run the phase-2 UPDATE manually with the full synth template (a queue's or ` +
          `topic's policy needs no delete first: phase 2's CREATE replaces it):\n`) +
      `       ${phase2RetryCommand(args.cfnStackName)}\n` +
      bucketRulesBeforeRerunLines(args.releases, '     ') +
      `  ${hasInlinePolicy ? 4 : 3}. Once phase 2 succeeds, clean up cdkd's stale state record.${orphan.note}\n` +
      `     Run: ${orphan.command}`
  );
}

/** The plan's line for a phase-2 UPDATE with nothing to create (go-to-k/cdkd#7436). */
export const PHASE2_UPDATE_ONLY_PLAN_LINE =
  'Phase 2 will then UPDATE the stack to the full synthesized template, restoring its Outputs ' +
  '(nothing to create).';

/**
 * The line after a phase-2 UPDATE, which also runs with nothing to create
 * (go-to-k/cdkd#7436: it restores what phase 1 left out of the template).
 */
export function phase2DoneLine(creates: number, recreates: number): string {
  const parts = [
    ...(creates > 0 ? [`${creates} non-importable resource(s) CREATEd`] : []),
    ...(recreates > 0 ? [`${recreates} IMPORT-unsupported resource(s) re-CREATEd`] : []),
  ];
  return parts.length > 0
    ? `✓ Phase 2: ${parts.join('; ')}.`
    : "✓ Phase 2: the stack's Outputs and the rest of the synthesized template applied.";
}

/** Every journaled attachment, for a message: `X on role R, the policy of queue Q`. */
export function describeJournal(journal: PreDeleteJournal): string {
  return journal.map(attachment).join(', ');
}

/**
 * What a force-quit between the pre-delete and the end of phase 2 leaves to
 * do on one stack (go-to-k/cdkd#7451): the second signal exits without the
 * put-back, so the policies may be removed, and running phase 2 by hand
 * re-CREATEs them from the template. Each line ends in a newline.
 */
export function forceQuitPhase2Lines(args: {
  cfnStackName: string;
  phase2Sent: boolean;
  recreate: readonly RecreateBeforePhase2Entry[];
  /** What the pre-delete removed or read so far. */
  journal: PreDeleteJournal;
  /** go-to-k/cdkd#7491: the bucket rules a by-hand phase 2 needs off first. */
  releases?: readonly BucketNotificationRelease[];
}): string {
  const { recreate } = args;
  const status = pasteableCommand(withPasteableAwsProfile('aws cloudformation describe-stacks'), [
    awsStackNameArg(args.cfnStackName),
    { literal: "--query 'Stacks[0].StackStatus'" },
  ]).command;
  return (
    (args.journal.length > 0
      ? `Removed or replaced so far: ${describeJournal(args.journal)}.\n`
      : '') +
    `cdkd state is UNCHANGED; DO NOT run \`cdkd deploy\` against ` +
    `${quotedOrNotShown(args.cfnStackName)}.\n` +
    (args.phase2Sent
      ? `Phase 2's UPDATE was submitted, and CloudFormation goes on with it. Wait until the ` +
        `stack is no longer *_IN_PROGRESS:\n  ${status}\n` +
        `If it is UPDATE_COMPLETE, phase 2 re-created the policies: skip the UPDATE below.\n`
      : `Phase 2 was not started.\n`) +
    `Run the phase-2 UPDATE by hand with the full synth template; it re-creates the policies` +
    (recreate.some((r) => r.resourceType === 'AWS::IAM::Policy')
      ? `. Delete the inline policies right before it (a NoSuchEntity answer means one is ` +
        `already gone):\n` +
        preDeleteManualCommands(recreate)
          .map((line) => `  ${line}\n`)
          .join('')
      : `:\n`) +
    `  ${phase2RetryCommand(args.cfnStackName)}\n` +
    bucketRulesBeforeRerunLines(args.releases, '')
  );
}

/** The single-stack export's force-quit recovery: {@link forceQuitPhase2Lines}, then the record clean-up. */
export function singleStackForceQuitRecovery(args: {
  cfnStackName: string;
  phase2Sent: boolean;
  recreate: readonly RecreateBeforePhase2Entry[];
  journal: PreDeleteJournal;
  orphan: { note: string; command: string };
  releases?: readonly BucketNotificationRelease[];
}): string {
  return (
    forceQuitPhase2Lines(args) +
    `Once phase 2 succeeds, clean up cdkd's stale state record.${args.orphan.note}\n` +
    `Run: ${args.orphan.command}\n`
  );
}

/** The single-stack export's error for a failed phase-2 UPDATE. */
export function phase2FailureError(args: {
  err: unknown;
  cfnStackName: string;
  phase2Creates: number;
  recreate: readonly RecreateBeforePhase2Entry[];
  putBack: PutBackResult;
  orphan: { note: string; command: string };
  /**
   * go-to-k/cdkd#7451: the export stopped on an interrupt rather than a
   * failure; `phase2Sent` once the UPDATE may have been executed, `failure`
   * when the step in flight also failed on its own.
   */
  interrupted?: { phase2Sent: boolean; failure?: unknown };
  /** go-to-k/cdkd#7491: the bucket rules a by-hand phase 2 needs off first. */
  releases?: readonly BucketNotificationRelease[];
}): Error {
  const { recreate, orphan, interrupted } = args;
  const msg = describeAwsFailure(args.err).detail;
  const phase2Count = args.phase2Creates + recreate.length;
  const hasInline = recreate.some((r) => r.resourceType === 'AWS::IAM::Policy');
  // Only an inline IAM policy is deleted again before a re-run: a queue's or
  // topic's policy is overwritten by phase 2's CREATE (go-to-k/cdkd#7437).
  // Interrupted before the UPDATE ran, each inline policy is attached again
  // (never deleted, or put back), whatever the put-back count.
  const deleteFirst =
    hasInline &&
    (args.putBack.restored > 0 || (interrupted !== undefined && !interrupted.phase2Sent));
  const make = (text: string): Error =>
    interrupted ? new ExportInterruptedError(text) : new Error(text);
  if (args.putBack.phase2Completed) {
    // The waiter gave up (or a call failed) after the UPDATE was accepted, and
    // it completed: nothing is left to re-run.
    return make(
      (interrupted
        ? `Phase 1 (IMPORT) succeeded; interrupted while waiting for phase 2 (UPDATE).\n\n`
        : `Phase 1 (IMPORT) succeeded; waiting for phase 2 (UPDATE) failed: ` +
          `${displayAwsMessage(msg)}\n\n`) +
        `CloudFormation reports ${quotedOrNotShown(args.cfnStackName)} UPDATE_COMPLETE: phase 2 ` +
        `completed, and the stack holds every resource.` +
        (args.putBack.bucketNote ? `\n${args.putBack.bucketNote}` : ' ') +
        `cdkd state is UNCHANGED; DO NOT run ` +
        `\`cdkd deploy\` against this stack. Finish by cleaning up cdkd's stale state ` +
        `record.${orphan.note}\n` +
        `     Run: ${orphan.command}`
    );
  }
  // go-to-k/cdkd#7436: an UPDATE with nothing to create only puts back what
  // phase 1 left out of the template; nothing was deleted before it.
  const missing =
    phase2Count > 0
      ? `contains the imported resources but is missing ${phase2Count} resource(s) (${args.phase2Creates} ` +
        `Custom Resource(s) + ${recreate.length} IMPORT-unsupported)`
      : `holds every resource, but not yet the template's Outputs (nor the rest of what ` +
        `phase 1 leaves out, such as the CDK metadata)`;
  const alsoFailed =
    interrupted?.failure !== undefined
      ? `The step in progress also failed: ` +
        `${displayAwsMessage(describeAwsFailure(interrupted.failure).detail)}\n\n`
      : '';
  const headline = !interrupted
    ? `Phase 1 (IMPORT) succeeded; phase 2 (UPDATE) failed: ${displayAwsMessage(msg)}\n\n`
    : (interrupted.phase2Sent
        ? `Phase 1 (IMPORT) succeeded; interrupted during phase 2 (UPDATE), which CloudFormation ` +
          `has not completed.\n\n`
        : `Phase 1 (IMPORT) succeeded; interrupted before phase 2 (UPDATE) was executed.\n\n`) +
      alsoFailed;
  const steps = [
    ...(interrupted && interrupted.failure === undefined
      ? []
      : [
          `Fix the failure cause${phase2Count > 0 ? ' (typically an onCreate Lambda error)' : ''}.\n`,
        ]),
    `${interrupted && !interrupted.phase2Sent ? 'Run' : 'Re-run'} the phase 2 UPDATE manually ` +
      `with the full synth template` +
      (deleteFirst
        ? `, right after deleting the inline policies ` +
          `${args.putBack.restored > 0 ? 'cdkd put back' : '(a NoSuchEntity answer means one is already gone)'}:\n` +
          preDeleteManualCommands(recreate)
            .map((line) => `       ${line}\n`)
            .join('')
        : ':\n') +
      `       ${phase2RetryCommand(args.cfnStackName)}\n` +
      bucketRulesBeforeRerunLines(args.releases, '     '),
    `Once phase 2 succeeds, clean up cdkd's stale state record.${orphan.note}\n` +
      `     Run: ${orphan.command}`,
  ];
  return make(
    headline +
      `The CloudFormation stack ${quotedOrNotShown(args.cfnStackName)} now ${missing}. ` +
      `cdkd state is UNCHANGED so you can inspect what's in it, but DO NOT run ` +
      `\`cdkd deploy\` against this stack (the imported resources are now ` +
      `CFn-managed). ` +
      (interrupted
        ? `Re-running \`cdkd export\` does NOT work — the existing-stack check rejects it. `
        : '') +
      `To recover:\n` +
      args.putBack.text +
      steps.map((step, n) => `  ${n + 1}. ${step}`).join('')
  );
}
