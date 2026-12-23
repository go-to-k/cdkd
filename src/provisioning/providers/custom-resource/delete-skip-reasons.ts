import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import type { DeleteContext } from '../../region-check.js';
import { stateOrphanRecordRemedy } from '../../state-orphan-remedy.js';
import type { MaskerFn } from '../../masked-retry-logger.js';

/**
 * Return undefined, never an identity function: a MaskerFn that masks nothing reads as a check
 * that ran.
 */
export function deletePathMasker(
  callerMask: MaskerFn | undefined,
  noEchoMask: MaskerFn | undefined
): MaskerFn | undefined {
  if (callerMask === undefined) return noEchoMask;
  if (noEchoMask === undefined) return callerMask;
  // noEchoMask must run first: a caller needle inside a longer NoEcho value would cut it and leak
  // its head and tail.
  return (text) => callerMask(noEchoMask(text));
}

export const CR_NO_PROPERTIES_SKIP_REASON = 'no properties in state — Delete handler not invoked';

export const CR_NO_SERVICE_TOKEN_SKIP_REASON =
  'no ServiceToken in state — Delete handler not invoked';

export const CR_MASKED_SERVICE_TOKEN_SKIP_REASON =
  'masked ServiceToken in state — Delete handler not invoked';

export const CR_NOECHO_PROPERTIES_SKIP_REASON =
  'NoEcho mask in recorded properties — Delete handler not invoked';

export const CR_MASKED_PROPERTIES_SKIP_REASON =
  'redaction mask in properties — Delete handler not invoked';

export const NOECHO_RERESOLUTION_BOUND =
  `cdkd re-resolves such a coordinate only where it holds the template ('cdkd destroy' ` +
  `with the app, or 'cdkd deploy --recreate-via-cc-api' naming this resource), and only ` +
  `while today's template reads a NoEcho parameter there with the property's text and inputs unchanged; ` +
  `an attribute a producer declared NoEcho has no template value to re-resolve.`;

export function noEchoPropertiesRemedy(
  context: DeleteContext | undefined,
  logicalId: string
): string {
  if (context?.supersededCopy === true) return CR_SUPERSEDED_COPY_REMEDY;
  if (noEchoSkipIsRetry(context)) {
    return (
      `cdkd is KEEPING the state record and the run exits non-zero, and the destroy KEPT every ` +
      `resource of this stack the custom resource depends on: once the values can be ` +
      `re-resolved (see above), re-run ${proseQuoted(cdkdRemedy('cdkd destroy'))} from the app, ` +
      `which sends the Delete. ${crGiveUpOneRecord(logicalId)}`
    );
  }
  return (
    `This delete is not part of a stack destroy (a 'cdkd deploy' template removal, replacement or rollback, ` +
    `or a 'cdkd rollback'). For a resource removed from the template the record is KEPT and every ` +
    `'cdkd deploy' skips it again: tear down what the handler manages by hand. ` +
    crDeploySkipTail(logicalId)
  );
}

export const CR_REFERENCE_SERVICE_TOKEN_SKIP_REASON =
  'dynamic reference as ServiceToken in state — handler not invoked';

/**
 * Fixed wording, no interpolation: deploy-side classifiers substring-match "not found" / "does not
 * exist" and would drop the record.
 */
export const CR_DELETE_INVOKE_FAILED_SKIP_REASON =
  'Delete request to the handler did not complete — resource unproven';

export const CR_DELETE_HANDLER_FAILED_SKIP_REASON =
  'Delete handler reported FAILED — resource unproven';

export const CR_BACKING_LAMBDA_GONE_SKIP_REASON =
  'backing Lambda function is gone — Delete handler not invoked';

export function crDestroyHandlerSkipRetry(logicalId: string): string {
  return (
    `This record is a retry: the destroy KEPT every resource of this stack the custom resource ` +
    `depends on (its handler's function, role and policies when this stack deploys them; a ` +
    `handler outside the stack is not this destroy's to delete). Fix what made the Delete fail ` +
    `and re-run the destroy you ran, which sends it to the handler again. ${crGiveUpOneRecord(logicalId)}`
  );
}

/**
 * Never suggest whole-stack `state orphan` here: it also drops the records kept for retry, leaving
 * resources untracked.
 */
function crGiveUpOneRecord(logicalId: string): string {
  const dropOne = pasteableCommand('cdkd state orphan', [
    { hole: 'stack' },
    { flag: '--stack-region', hole: 'region' },
    { flag: '--resource', value: logicalId, hole: 'logicalId', opts: { plainIdent: true } },
  ]).command;
  return (
    `To give up instead, tear down by hand what the handler manages, drop only this record with ` +
    `${dropOne} (never without --resource here: that also drops the records the destroy kept, ` +
    `leaving those resources in AWS untracked), then re-run the destroy to delete what it kept.`
  );
}

export const CR_SUPERSEDED_COPY_REMEDY =
  `This is an old copy a replacement left to delete, with no state record of its own. ` +
  `Unless a later deploy or destroy reports it deleted, tear down by hand what the handler manages.`;

/**
 * On a stack destroy this is a retry even with no template held, since a later run may resolve the
 * value. A superseded copy keeps no record to retry.
 */
export function noEchoSkipIsRetry(context: DeleteContext | undefined): boolean {
  return context?.stackDestroy === true && context.supersededCopy !== true;
}

export const DEPLOY_SKIP_CAVEAT =
  `NOTE this arm is ALSO reached from cdkd deploy. Since issue 1762 the DELETE of a resource ` +
  `removed from the template behaves like destroy — the record is KEPT and the next deploy ` +
  `re-attempts it — but a REPLACEMENT / rollback delete FAILS the resource instead ` +
  `(https://github.com/go-to-k/cdkd/issues/1762), leaving the old one untracked; there, tear the resource down by hand.`;

/**
 * Outside a stack destroy, never advise bare `cdkd state orphan <stack>`: it drops the records of
 * every live resource.
 */
export function crDeployNoStateOrphan(logicalId: string): string {
  // Offer the record drop only for a resource gone from the template; otherwise the next deploy
  // sends a fresh Create.
  return (
    `For a resource removed from the template, to give up on the delete and stop tracking it, ` +
    `drop the record with ${stateOrphanRecordRemedy(undefined, logicalId)}.`
  );
}

export function crDeploySkipTail(logicalId: string): string {
  return (
    `Meanwhile ${proseQuoted(cdkdRemedy('cdkd deploy', '--allow-unaddressed'))} exits 0 (a deploy-only flag; 'cdkd rollback' has none); ` +
    `the record stays and each deploy re-attempts the delete. ` +
    `A delete-first REPLACEMENT or a rollback delete usually FAILS the resource and keeps the record ` +
    `(https://github.com/go-to-k/cdkd/issues/1762). Where the other copy already exists (a replacement that ` +
    `created the new resource first, or a rollback that re-created the old one first), the skip only warns ` +
    `and the surviving copy is no longer tracked, so tear it down by hand. ` +
    crDeployNoStateOrphan(logicalId)
  );
}

export const CR_DEPLOY_HANDLER_SKIP_HEAD =
  `This delete is not part of a stack destroy (a 'cdkd deploy' template removal, replacement or rollback, or a 'cdkd rollback'). ` +
  `For a resource removed from the template the record is KEPT and the next 'cdkd deploy' re-sends the Delete: ` +
  `fix what made it fail (the handler's Delete logic, or what stopped the invoke) and re-deploy. That reaches ` +
  `the handler only while its function exists: if this deploy also deleted the backing Lambda, the next deploy ` +
  `finds it gone and DROPS the record with a warning, so tear down what the handler manages by hand. `;

export const CR_DEPLOY_UNADDRESSABLE_HEAD =
  `This delete is not part of a stack destroy (a 'cdkd deploy' template removal, replacement or rollback, or a 'cdkd rollback'). ` +
  `For a resource removed from the template the record is KEPT and every 'cdkd deploy' skips it again until ` +
  `ServiceToken is restored: put the provider's Lambda function or SNS topic ARN back in state.json and ` +
  `re-deploy, which sends the Delete while that handler exists. If its Lambda function is gone, that deploy ` +
  `DROPS the record with a warning instead, so tear down what the handler manages by hand. `;

export function crDestroyUnaddressableRemedy(
  context: DeleteContext | undefined,
  logicalId: string
): string {
  return (
    `Tear the resource down by hand, then drop the record with ${stateOrphanRecordRemedy(context, logicalId)}. ` +
    `Restoring ServiceToken (the provider's Lambda function or SNS topic ARN) in state.json and re-running ` +
    `helps only while that handler still exists: a destroy goes on to delete its backing Lambda.`
  );
}

export function handlerSkipRemedy(context: DeleteContext | undefined, logicalId: string): string {
  if (context?.supersededCopy === true) return `. ${CR_SUPERSEDED_COPY_REMEDY}`;
  return context?.stackDestroy === true
    ? ` — cdkd is KEEPING the state record and the run exits non-zero. ${crDestroyHandlerSkipRetry(logicalId)}`
    : `. ${CR_DEPLOY_HANDLER_SKIP_HEAD}${crDeploySkipTail(logicalId)}`;
}

/**
 * No `state orphan` advice, even `--resource`: the template still declares it, so the next deploy
 * would send a fresh Create.
 */
export function crUnresolvedTokenUpdateRemedy(): string {
  return (
    `This indicates an unresolved value in the template, or, on a rollback, in the resource's recorded ` +
    `state. Check that the template resolves ServiceToken to the provider's Lambda function or SNS topic ` +
    `ARN and re-deploy; a rollback replays the recorded value, so restore the template and re-deploy ` +
    `instead. Do not drop this record with 'cdkd state orphan', with or without --resource: the template ` +
    `still declares the resource, so the next deploy would send the handler a fresh Create and leave what ` +
    `it already manages untracked.`
  );
}

export const CR_UNRESOLVED_TOKEN_CREATE_REMEDY =
  `This indicates an unresolved value in the template, or, on a rollback, in the resource's recorded ` +
  `state. Check that the template resolves ServiceToken to the provider's Lambda function or SNS topic ` +
  `ARN; a rollback replays the recorded value, so restore the template and re-deploy instead.`;

export function unresolvedTokenDeleteRemedy(
  context: DeleteContext | undefined,
  logicalId: string
): string {
  if (context?.supersededCopy === true) {
    return (
      `if state.json lists this old copy under supersededResources, put the provider's Lambda ` +
      `function or SNS topic ARN back as ServiceToken there and re-run; otherwise tear down by hand ` +
      `what the handler manages.`
    );
  }
  return context?.stackDestroy === true
    ? `re-run ${proseQuoted(cdkdRemedy('cdkd import'))}, or drop the record with ${stateOrphanRecordRemedy(context, logicalId)}, to recover.`
    : `put the provider's Lambda function or SNS topic ARN back as ServiceToken in state.json and ` +
        `re-run to recover. ${crDeployNoStateOrphan(logicalId)}`;
}

export function unaddressableServiceTokenRemedy(
  context: DeleteContext | undefined,
  logicalId: string
): string {
  if (context?.supersededCopy === true) return CR_SUPERSEDED_COPY_REMEDY;
  return context?.stackDestroy === true
    ? crDestroyUnaddressableRemedy(context, logicalId)
    : `${CR_DEPLOY_UNADDRESSABLE_HEAD}${crDeploySkipTail(logicalId)}`;
}
