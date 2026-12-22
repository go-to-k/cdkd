import type { PipesPipeProvider } from '../pipes-provider.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  CreatePipeCommand,
  DeletePipeCommand,
  NotFoundException,
  type PipeEnrichmentParameters,
  type PipeLogConfigurationParameters,
} from '@aws-sdk/client-pipes';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { generatedNameFor } from '../../resource-name.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import {
  continueAfterDeadline,
  enclosingDeadlineExpired,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { orphanCommandRegionArg } from '../orphan-report.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import {
  PIPE_CLEANUP_MAX_WAIT_MS,
  PIPE_POLL_INTERVAL_MS,
  PIPE_ROLE_PROPAGATION_RECREATES,
  PIPE_TYPE,
  isRolePermissionCreateFailure,
  deleteFailureClassifier,
  desiredTagMap,
  pipeIdentityToken,
  toSdkSourceParameters,
  toSdkTargetParameters,
} from './shared.js';

/**
 * `create()`'s pre-flight: every check it makes on the bag before any AWS
 * call. It makes no call, so a destroy-then-create replacement runs it BEFORE
 * deleting the old pipe (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function createPreflight(
  this: PipesPipeProvider,
  logicalId: string,
  _resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: Record<string, string> } {
  return { tags: desiredTagMap(properties['Tags'], logicalId) };
}

export async function create(
  this: PipesPipeProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  // Pipe names: 1-64 chars of [.\-_A-Za-z0-9]. generateResourceName's
  // stack-prefixed output keeps to that charset and `maxLength` caps it.
  const name =
    (properties['Name'] as string | undefined) ?? generatedNameFor('AWS::Pipes::Pipe', logicalId);
  const { tags } = createPreflight.call(this, logicalId, resourceType, properties, context);
  this.logger.debug(mask(`Creating Pipe ${logicalId}: ${name}`));

  // go-to-k/cdkd#7652: a pipe created moments after its role's policy can go
  // CREATE_FAILED because the role cannot yet use the grant (IAM
  // propagation). CloudFormation's deploy latency lets IAM settle first;
  // cdkd deletes that pipe and creates it again, a bounded number of times.
  for (let recreates = 0; ; recreates++) {
    throwIfDeadlineExpired();
    // go-to-k/cdkd#4606: the token a failed settle's mark carries, from
    // CreatePipe's own answer: a settle that failed because DescribePipe
    // cannot run fails the engine's journaling-time read too.
    let createdIdentity: string | undefined;
    try {
      const created = await this.getCreateClient().send(
        new CreatePipeCommand({
          Name: name,
          RoleArn: properties['RoleArn'] as string,
          Source: properties['Source'] as string,
          Target: properties['Target'] as string,
          ...(properties['Description'] !== undefined && {
            Description: properties['Description'] as string,
          }),
          ...(properties['DesiredState'] !== undefined && {
            DesiredState: properties['DesiredState'] as 'RUNNING' | 'STOPPED',
          }),
          ...(properties['SourceParameters'] !== undefined && {
            SourceParameters: toSdkSourceParameters(properties['SourceParameters']),
          }),
          ...(properties['Enrichment'] !== undefined && {
            Enrichment: properties['Enrichment'] as string,
          }),
          ...(properties['EnrichmentParameters'] !== undefined && {
            EnrichmentParameters: properties['EnrichmentParameters'] as PipeEnrichmentParameters,
          }),
          ...(properties['TargetParameters'] !== undefined && {
            TargetParameters: toSdkTargetParameters(properties['TargetParameters']),
          }),
          ...(properties['LogConfiguration'] !== undefined && {
            LogConfiguration: properties['LogConfiguration'] as PipeLogConfigurationParameters,
          }),
          ...(properties['KmsKeyIdentifier'] !== undefined && {
            KmsKeyIdentifier: properties['KmsKeyIdentifier'] as string,
          }),
          ...(Object.keys(tags).length > 0 && { Tags: tags }),
        })
      );
      createdIdentity = pipeIdentityToken(name, created?.Arn, created?.CreationTime);
      // go-to-k/cdkd#5511: reported before the settle wait.
      reportCreatedResource(logicalId, resourceType, name, createdIdentity);
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      // AWS echoes resolved inputs into its text: masked like the settle
      // reason (`waitForSettled`).
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Pipe ${logicalId}: ${text}` +
              (recreates > 0
                ? ` (while re-creating it, attempt ${String(recreates)} of ${String(PIPE_ROLE_PROPAGATION_RECREATES)}, after it went CREATE_FAILED because its role could not yet use a permission it was just granted)`
                : ''),
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }

    // The pipe now EXISTS. A failed settle (a *_FAILED state, the cap, a
    // Ctrl-C) would otherwise leave it alive with nothing recorded: invisible
    // to `cdkd destroy`, and holding the name the next deploy creates.
    try {
      const settled = await this.waitForSettled(name, logicalId, resourceType, 'create', mask);
      return { physicalId: name, attributes: this.attributesOf(settled) };
    } catch (error) {
      const recreate =
        isRolePermissionCreateFailure(error) && recreates < PIPE_ROLE_PROPAGATION_RECREATES;
      const cleanup = { gone: false };
      const thrown = await continueAfterDeadline(() =>
        this.retireFailedCreate(
          name,
          logicalId,
          resourceType,
          error,
          mask,
          createdIdentity,
          recreate ? cleanup : undefined
        )
      );
      // Every surfaced failure after a re-create says so (discarded when the
      // loop re-creates again).
      if (recreates > 0 && isRolePermissionCreateFailure(error)) {
        thrown.message +=
          ` (cdkd re-created the pipe ${recreates} time(s) while waiting for its role's ` +
          'permissions to propagate; check that the role grants what the source and target need)';
      }
      // Only a pipe confirmed gone frees the name for the next CreatePipe.
      if (recreate && cleanup.gone) {
        // The engine's deadline is a race that does not stop this loop, and a
        // Ctrl-C latched during the cleanup: neither may send another
        // CreatePipe (the pipe is gone and retracted, so nothing is left).
        const watch = startInterruptWatch(`Pipe ${logicalId} re-create`);
        try {
          if (watch.isInterrupted()) {
            // Keep what ended the attempt: the failure, its note on the deleted
            // pipe, and AWS's reason on its cause chain.
            const interrupted = watch.onInterrupted();
            interrupted.message += ` before re-creating the pipe, after: ${thrown.message}`;
            interrupted.cause = thrown;
            throw interrupted;
          }
        } finally {
          watch.dispose();
        }
        if (enclosingDeadlineExpired()) throw thrown;
        this.logger.info(
          safeMsg`Pipe ${logicalId}: its role could not yet use a permission it was just granted (IAM propagation); re-creating the pipe (${String(recreates + 1)}/${String(PIPE_ROLE_PROPAGATION_RECREATES)})`
        );
        continue;
      }
      throw thrown;
    }
  }
}

/**
 * After `CreatePipe` succeeded and the settle wait failed: delete the pipe
 * so it does not survive unrecorded, then return the ORIGINAL error (an
 * AWS-authored one wrapped first), extended with what happened to the pipe.
 * The gone wait is SHORT (a failed create must not also spend the full
 * delete wait), so the message claims the pipe is gone only when a read
 * confirmed it.
 */
export async function retireFailedCreate(
  this: PipesPipeProvider,
  name: string,
  logicalId: string,
  resourceType: string,
  error: unknown,
  mask: MaskerFn,
  createdIdentity: string | undefined,
  cleanup?: { gone: boolean }
): Promise<Error> {
  // A settle read can rethrow an AWS-authored failure (a denied
  // DescribePipe), whose text names the caller: wrap it like the CreatePipe
  // failure (go-to-k/cdkd#2319) so the notes below join a message that
  // carries its class, not AWS's text. cdkd's own settle errors stay as
  // they are.
  const original = describeAwsFailure(error).redacted
    ? this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Pipe ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            name,
            error instanceof Error ? error : undefined
          )
      )
    : (error as Error);
  // go-to-k/cdkd#4583: CreatePipe returned, so `name` (the id delete() takes)
  // is this create's pipe; name it for the failed-CREATE journal whenever it
  // may still be there, with CreatePipe's identity token (#4606). Terminal:
  // the pipe left behind holds the name, so a replayed CreatePipe can only
  // collide with it, and the engine's retry (an AccessDenied settle read
  // matches its IAM-propagation pattern) would replace this message, and
  // the delete advice in it, with "already exists".
  const leftBehind = (): Error =>
    markNonRetryable(
      markCreatedBeforeFailure(original, logicalId, resourceType, name, createdIdentity)
    );
  // The pipe survives, live and journaled: say so and how to delete it,
  // named with the client's region (the name alone would address a
  // same-named pipe in the profile's default region).
  const orphaned = async (why: string): Promise<Error> => {
    const aws = pasteableAwsCommand(mask);
    const region = await orphanCommandRegionArg(this.getClient(), aws);
    const command = aws`aws pipes delete-pipe --name ${name}${region}`;
    original.message +=
      ` (cdkd could not delete the pipe it had created: ${why}; outside a rollback's re-create, the failed deploy's rollback ` +
      `journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}. ` +
      (command.text !== undefined
        ? `Otherwise delete it yourself with: ${command.text})`
        : `Otherwise delete it yourself from the EventBridge Pipes console.)`);
    return leftBehind();
  };
  try {
    await this.getClient().send(new DeletePipeCommand({ Name: name }));
  } catch (cleanupError) {
    if (cleanupError instanceof NotFoundException) {
      retractCreatedResource(logicalId, resourceType, name);
      if (cleanup) cleanup.gone = true;
      return original;
    }
    return orphaned(describeAwsFailure(cleanupError).summary);
  }
  let gone = false;
  let sawDeleting = false;
  try {
    await waitForGoneAfterDelete({
      what: `Pipe ${name}`,
      resourceType: PIPE_TYPE,
      describe: async () => {
        const state = await this.readStateForDelete(name);
        if (state === undefined) gone = true;
        if (state === 'DELETING') sawDeleting = true;
        return state;
      },
      failedStatus: deleteFailureClassifier(PIPE_TYPE, logicalId, name),
      logger: this.logger,
      pollIntervalMs: PIPE_POLL_INTERVAL_MS,
      maxWaitMs: PIPE_CLEANUP_MAX_WAIT_MS,
      sleep: this.sleep,
      now: this.now,
    });
  } catch {
    // Only a terminal delete state throws here: AWS will not finish it.
    return orphaned('its delete did not complete (AWS reports a failed or rolled-back delete)');
  }
  if (gone) {
    retractCreatedResource(logicalId, resourceType, name);
    if (cleanup) cleanup.gone = true;
    original.message += ' (cdkd deleted the pipe it had created, so nothing is left behind)';
    return original;
  }
  // Not confirmed gone: the wait ended on its cap, a Ctrl-C (which can mean
  // no read at all), or a status read that failed. Only a DELETING read
  // shows the delete progressing; without one, cdkd cannot say it did.
  if (sawDeleting) {
    retractCreatedResource(logicalId, resourceType, name);
    original.message +=
      ' (cdkd started deleting the pipe it had created; a re-deploy may report the ' +
      'name in use until AWS finishes)';
    return original;
  }
  const aws = pasteableAwsCommand(mask);
  const region = await orphanCommandRegionArg(this.getClient(), aws);
  const describe = aws`aws pipes describe-pipe --name ${name}${region}`;
  const remove = aws`aws pipes delete-pipe --name ${name}${region}`;
  original.message +=
    ' (cdkd asked AWS to delete the pipe it had created but could not confirm the delete ' +
    'progressed; ' +
    (describe.text !== undefined && remove.text !== undefined
      ? // No backticks around the command: pasted, they would run it.
        `if ${describe.text} still shows it, delete it with: ${remove.text})`
      : 'if the EventBridge Pipes console still shows it, delete it there.)');
  return leftBehind();
}
