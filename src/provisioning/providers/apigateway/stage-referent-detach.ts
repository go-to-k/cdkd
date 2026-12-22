import {
  GetStageCommand,
  NotFoundException,
  UpdateStageCommand,
} from '@aws-sdk/client-api-gateway';
import type { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { isPlainObjectBlock } from './shared.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * go-to-k/cdkd#7538: a stage keeps a client certificate or canary its
 * template removed, as CloudFormation keeps it (removal-restore.ts). When a
 * LATER deploy removes the certificate or the canary's deployment itself,
 * nothing in the stage's template changed, so no stage update detaches it, and
 * API Gateway refuses the delete while the stage still references it
 * (measured, us-east-1):
 *
 * - `Cannot delete client certificate. Certificate ID '<id>', is referenced in
 *   stage <name>.` (also in Cloud Control's `StatusMessage`);
 * - `Active stages with canary settings pointing to this deployment must be
 *   moved or deleted`.
 *
 * cdkd before #7538 had detached on the first deploy, so the second one
 * succeeded; CloudFormation's cleanup fails the delete and leaves the
 * referent live outside the stack. On such a refusal the delete detaches
 * every stage of THIS stack whose record holds the kept reference only as an
 * observed value (its template declares none), drops that observed value from
 * the record, and retries once. A stage outside the stack, or one whose
 * template still declares the reference, is never touched: the refusal stands,
 * naming the stage and the remedy.
 */

/** What a stage holds that a delete is refused over. */
export type StageReferent =
  | { readonly kind: 'certificate'; readonly id: string }
  | { readonly kind: 'canary'; readonly id: string; readonly restApiId: string };

const CERT_REFUSAL =
  /Cannot delete client certificate\. Certificate ID '[^']+', is referenced in stage ([A-Za-z0-9_-]+)\./;
const CANARY_REFUSAL =
  /Active stages with canary settings pointing to this deployment must be moved or deleted/;

/**
 * Whether `error` is API Gateway refusing to delete `kind` because a stage
 * references it; for a certificate, with the stage AWS named.
 */
export function stageReferenceRefusal(
  error: unknown,
  kind: StageReferent['kind']
): { stageName?: string } | undefined {
  const text = error instanceof Error ? error.message : undefined;
  if (text === undefined) return undefined;
  if (kind === 'canary') return CANARY_REFUSAL.test(text) ? {} : undefined;
  const match = CERT_REFUSAL.exec(text);
  return match === null ? undefined : { stageName: match[1]! };
}

interface HoldingStage {
  readonly logicalId: string;
  readonly restApiId: string;
  readonly stageName: string;
}

/** The stack's stage records holding `referent` as a kept (observed, undeclared) value. */
export function stackStagesHolding(referent: StageReferent): HoldingStage[] {
  const view = getStackRecords();
  if (view === undefined) return [];
  const holding: HoldingStage[] = [];
  for (const [logicalId, record] of view.live()) {
    if (record.resourceType !== 'AWS::ApiGateway::Stage') continue;
    const restApiId = record.properties?.['RestApiId'];
    const observed = record.observedProperties;
    if (typeof restApiId !== 'string' || observed === undefined) continue;
    const holds =
      referent.kind === 'certificate'
        ? record.properties['ClientCertificateId'] === undefined &&
          observed['ClientCertificateId'] === referent.id
        : record.properties['CanarySetting'] === undefined &&
          restApiId === referent.restApiId &&
          isPlainObjectBlock(observed['CanarySetting']) &&
          observed['CanarySetting']['DeploymentId'] === referent.id;
    if (holds) holding.push({ logicalId, restApiId, stageName: record.physicalId });
  }
  return holding;
}

/**
 * go-to-k/cdkd#7784: the stack's stage records whose template declares no
 * CanarySetting and whose record names no canary deployment at all, so only a
 * live read can tell whether they hold `referent`. A stage whose template
 * dropped its canary's DeploymentId keeps the live canary (#7776), and an
 * in-place update rebuilds its record without an observed side until the
 * deploy's end, so a later deploy removing the CanarySetting block finds no
 * recorded value naming the deployment.
 */
function canaryLiveCandidates(referent: StageReferent & { kind: 'canary' }): HoldingStage[] {
  const view = getStackRecords();
  if (view === undefined) return [];
  const candidates: HoldingStage[] = [];
  for (const [logicalId, record] of view.live()) {
    if (record.resourceType !== 'AWS::ApiGateway::Stage') continue;
    const restApiId = record.properties?.['RestApiId'];
    if (restApiId !== referent.restApiId || record.properties['CanarySetting'] !== undefined)
      continue;
    const observed: unknown = record.observedProperties?.['CanarySetting'];
    // An observed canary naming a deployment is {@link stackStagesHolding}'s.
    if (isPlainObjectBlock(observed) && typeof observed['DeploymentId'] === 'string') continue;
    candidates.push({ logicalId, restApiId, stageName: record.physicalId });
  }
  return candidates;
}

/**
 * Detach `referent` from every stage {@link stackStagesHolding} names, and,
 * for a canary, every {@link canaryLiveCandidates} stage whose LIVE canary
 * points at it, and drop the kept value from each record. A stage already
 * gone counts toward the retry, its record left as it is.
 *
 * @returns how many stages it detached; 0 means retrying the delete is pointless.
 */
export async function detachStackStages(
  client: APIGatewayClient,
  referent: StageReferent,
  log: { warn(message: string): void }
): Promise<number> {
  const stages = stackStagesHolding(referent);
  const key = referent.kind === 'certificate' ? 'ClientCertificateId' : 'CanarySetting';
  if (referent.kind === 'canary') {
    // On this refusal path only: one GetStage per candidate. A read that fails
    // detaches nothing (fail-closed); a stage already gone holds nothing.
    for (const candidate of canaryLiveCandidates(referent)) {
      let liveDeploymentId: string | undefined;
      try {
        const live = await client.send(
          new GetStageCommand({ restApiId: candidate.restApiId, stageName: candidate.stageName })
        );
        liveDeploymentId = live.canarySettings?.deploymentId;
      } catch (error) {
        if (!(error instanceof NotFoundException)) {
          log.warn(
            `${candidate.logicalId} (AWS::ApiGateway::Stage): could not read its live canary, ` +
              `so cdkd does not detach it.`
          );
        }
        continue;
      }
      if (liveDeploymentId === referent.id) stages.push(candidate);
    }
  }
  for (const stage of stages) {
    throwIfDeadlineExpired();
    try {
      await client.send(
        new UpdateStageCommand({
          restApiId: stage.restApiId,
          stageName: stage.stageName,
          patchOperations: [
            referent.kind === 'certificate'
              ? { op: 'replace', path: '/clientCertificateId', value: '' }
              : { op: 'remove', path: '/canarySettings' },
          ],
        })
      );
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      // Gone (a destroy deleting it beside the referent): the retry may now
      // succeed, but nothing this call did shows the record's value moved.
      continue;
    }
    getStackRecords()?.recordObservedDropped?.(stage.logicalId, key);
    log.warn(
      `${stage.logicalId} (AWS::ApiGateway::Stage): detached its ${key} so the ` +
        `${referent.kind === 'certificate' ? 'client certificate' : 'canary deployment'} ` +
        `removed from the stack can be deleted (its template declares none).`
    );
  }
  return stages.length;
}

/**
 * Whether a stage record of THIS stack, on the referent's REST API, declares a
 * CanarySetting block: the only holder the template advice can reach (a
 * nested child's stage is outside {@link getStackRecords}).
 */
function stackDeclaresCanaryOn(referent: StageReferent & { kind: 'canary' }): boolean {
  const view = getStackRecords();
  if (view === undefined) return false;
  for (const [, record] of view.live()) {
    if (record.resourceType !== 'AWS::ApiGateway::Stage') continue;
    if (record.properties?.['RestApiId'] !== referent.restApiId) continue;
    if (isPlainObjectBlock(record.properties['CanarySetting'])) return true;
  }
  return false;
}

/** The refusal's text, extended with who holds the referent and what to do. */
export function stageReferenceRemedy(
  referent: StageReferent,
  refusal: { stageName?: string },
  options: { stackDestroy?: boolean; maskSecrets?: (text: string) => string } = {}
): string {
  const holder =
    refusal.stageName !== undefined ? `stage ${refusal.stageName}` : 'a stage with a canary';
  const notDetached =
    `${holder} still references it, and cdkd did not detach it (it detaches only a stage of ` +
    `this stack whose template declares none).`;
  if (referent.kind === 'certificate') {
    return (
      `${notDetached} Clear that stage's clientCertificateId (aws apigateway update-stage ` +
      `--patch-operations op=replace,path=/clientCertificateId,value=), or declare the empty ` +
      `value in its template, then re-run.`
    );
  }
  // go-to-k/cdkd#7784: never an empty canary deployment id, which API Gateway
  // refuses ("Deployment id must be non-empty"). CloudFormation instead
  // reports this delete done and leaves the deployment live, still serving
  // canary traffic: the orphan #7538 already departs from CloudFormation to avoid.
  const aws = pasteableAwsCommand(options.maskSecrets);
  const find = aws`aws apigateway get-stages --rest-api-id ${referent.restApiId}`;
  const clear = aws`aws apigateway update-stage --rest-api-id ${referent.restApiId} --stage-name STAGE_NAME --patch-operations op=remove,path=/canarySettings`;
  const byHand =
    `find the stage whose canarySettings.deploymentId is this deployment (${find.render()}) ` +
    `and clear its canarySettings (${clear.render()}, with STAGE_NAME replaced)`;
  // A destroy deletes the stage too, and a stage outside this stack (a nested
  // stack's, another stack's) is detached by no edit of this template: only
  // the commands help either.
  if (options.stackDestroy === true || !stackDeclaresCanaryOn(referent)) {
    return `${notDetached} ${byHand[0]!.toUpperCase()}${byHand.slice(1)}, then re-run.`;
  }
  return (
    `${notDetached} In that stage's template, declare CanarySetting.DeploymentId to a ` +
    `deployment that stays in the stack, or remove the CanarySetting block (cdkd then ` +
    `detaches it), then re-run. A stage outside this stack: ${byHand}.`
  );
}
