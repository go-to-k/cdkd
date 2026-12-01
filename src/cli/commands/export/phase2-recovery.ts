import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { type AwsClients } from '../../../utils/aws-clients.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayAwsMessage, safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { phase2RetryCommand } from './command-helpers.js';
import { type RecreateBeforePhase2Entry } from './plan-types.js';
import { preDeleteManualCommands } from './pre-delete.js';
import {
  isPreDeletedResourcePolicy,
  restorePreDeletedPolicies,
  waitForStackToSettle,
  type PreDeleteJournal,
  type PreDeletedPolicy,
} from './pre-delete-restore.js';
import { plainOrNotShown, quotedOrNotShown, recordValueOrNotShown } from './render.js';

// `recordValueOrNotShown`: both names come from the state record, and the
// message ends in commands to paste.
const attachment = (e: PreDeletedPolicy): string =>
  isPreDeletedResourcePolicy(e)
    ? `the policy of ${e.kind} ${recordValueOrNotShown(e.target)}`
    : `${recordValueOrNotShown(e.policyName)} on ${e.kind} ${recordValueOrNotShown(e.principal)}`;

/** What {@link putBackPreDeleted} did, and the lines the failure message carries about it. */
export interface PutBackResult {
  /** Each line ends in a newline; '' when nothing was removed. */
  text: string;
  /** How many attachments are back, which phase 2 must find deleted again. */
  restored: number;
  /** CloudFormation reports `UPDATE_COMPLETE` once settled: phase 2 did complete. */
  phase2Completed?: true;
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
}): Promise<PutBackResult> {
  // go-to-k/cdkd#7437: before phase 2 (no `stack`) a queue's or topic's
  // policy was only read, never changed, so there is nothing to put back.
  const journal = args.stack
    ? args.journal
    : args.journal.filter((e) => !isPreDeletedResourcePolicy(e));
  if (journal.length === 0) return { text: '', restored: 0 };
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
      : kinds[0]!;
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
  let status: string | undefined;
  if (args.stack) {
    logger.info(
      safeMsg`Waiting for CloudFormation to finish with ${quotedOrNotShown(args.stack.cfnStackName)} ` +
        safeMsg`before putting back the ${journal.length} ${noun} the export removed...`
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
          `  - cdkd did NOT put back the ${journal.length} ${noun} ${iamOnly ? 'it removed before phase 2' : 'phase 2 replaced'} ` +
          `(${all}): CloudFormation was still changing the stack (or it could not ` +
          `be read) when cdkd stopped waiting, and its rollback would remove them again. Those ` +
          `${holders} ${iamOnly ? 'are' : 'may be'} WITHOUT the policies now. Once the stack is no longer *_IN_PROGRESS, ` +
          `${reattach} each one from the PolicyDocument cdkd state records for it (cdkd state is ` +
          `unchanged), or finish phase 2 by hand.\n`,
      };
    }
    if (status === 'UPDATE_COMPLETE') {
      return {
        restored: 0,
        phase2Completed: true,
        text:
          `  - CloudFormation reports the stack UPDATE_COMPLETE: phase 2 completed after all, so ` +
          `the policies it created are attached; cdkd did not write its own copies.\n`,
      };
    }
  }
  logger.info(safeMsg`Putting back the ${journal.length} ${noun} the export removed...`);
  const outcome = await (args.restore ?? restorePreDeletedPolicies)(journal);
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

/** The single-stack export's error for a failed phase-2 UPDATE. */
export function phase2FailureError(args: {
  err: unknown;
  cfnStackName: string;
  phase2Creates: number;
  recreate: readonly RecreateBeforePhase2Entry[];
  putBack: PutBackResult;
  orphan: { note: string; command: string };
}): Error {
  const { recreate, orphan } = args;
  const msg = describeAwsFailure(args.err).detail;
  const phase2Count = args.phase2Creates + recreate.length;
  // Only an inline IAM policy is deleted again before a re-run: a queue's or
  // topic's policy is overwritten by phase 2's CREATE (go-to-k/cdkd#7437).
  const deleteFirst =
    args.putBack.restored > 0 && recreate.some((r) => r.resourceType === 'AWS::IAM::Policy');
  if (args.putBack.phase2Completed) {
    // The waiter gave up (or a call failed) after the UPDATE was accepted, and
    // it completed: nothing is left to re-run.
    return new Error(
      `Phase 1 (IMPORT) succeeded; waiting for phase 2 (UPDATE) failed: ` +
        `${displayAwsMessage(msg)}\n\n` +
        `CloudFormation reports ${quotedOrNotShown(args.cfnStackName)} UPDATE_COMPLETE: phase 2 ` +
        `completed, and the stack holds every resource. cdkd state is UNCHANGED; DO NOT run ` +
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
  return new Error(
    `Phase 1 (IMPORT) succeeded; phase 2 (UPDATE) failed: ${displayAwsMessage(msg)}\n\n` +
      `The CloudFormation stack ${quotedOrNotShown(args.cfnStackName)} now ${missing}. ` +
      `cdkd state is UNCHANGED so you can inspect what's in it, but DO NOT run ` +
      `\`cdkd deploy\` against this stack (the imported resources are now ` +
      `CFn-managed). To recover:\n` +
      args.putBack.text +
      `  1. Fix the failure cause${phase2Count > 0 ? ' (typically an onCreate Lambda error)' : ''}.\n` +
      `  2. Re-run the phase 2 UPDATE manually with the full synth template` +
      (deleteFirst
        ? `, right after deleting the inline policies cdkd put back:\n` +
          preDeleteManualCommands(recreate)
            .map((line) => `       ${line}\n`)
            .join('')
        : ':\n') +
      `       ${phase2RetryCommand(args.cfnStackName)}\n` +
      `  3. Once phase 2 succeeds, clean up cdkd's stale state record.${orphan.note}\n` +
      `     Run: ${orphan.command}`
  );
}
