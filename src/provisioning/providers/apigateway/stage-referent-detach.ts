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
 * Detach a kept certificate/canary only from this stack's stages that record it as observed and
 * whose template declares none.
 */

export type StageReferent =
  | { readonly kind: 'certificate'; readonly id: string }
  | { readonly kind: 'canary'; readonly id: string; readonly restApiId: string };

const CERT_REFUSAL =
  /Cannot delete client certificate\. Certificate ID '[^']+', is referenced in stage ([A-Za-z0-9_-]+)\./;
const CANARY_REFUSAL =
  /Active stages with canary settings pointing to this deployment must be moved or deleted/;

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
    if (isPlainObjectBlock(observed) && typeof observed['DeploymentId'] === 'string') continue;
    candidates.push({ logicalId, restApiId, stageName: record.physicalId });
  }
  return candidates;
}

export async function detachStackStages(
  client: APIGatewayClient,
  referent: StageReferent,
  log: { warn(message: string): void }
): Promise<number> {
  const stages = stackStagesHolding(referent);
  const key = referent.kind === 'certificate' ? 'ClientCertificateId' : 'CanarySetting';
  if (referent.kind === 'canary') {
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
  // Never suggest an empty canary deployment id: API Gateway refuses it.
  const aws = pasteableAwsCommand(options.maskSecrets);
  const find = aws`aws apigateway get-stages --rest-api-id ${referent.restApiId}`;
  const clear = aws`aws apigateway update-stage --rest-api-id ${referent.restApiId} --stage-name STAGE_NAME --patch-operations op=remove,path=/canarySettings`;
  const byHand =
    `find the stage whose canarySettings.deploymentId is this deployment (${find.render()}) ` +
    `and clear its canarySettings (${clear.render()}, with STAGE_NAME replaced)`;
  if (options.stackDestroy === true || !stackDeclaresCanaryOn(referent)) {
    return `${notDetached} ${byHand[0]!.toUpperCase()}${byHand.slice(1)}, then re-run.`;
  }
  return (
    `${notDetached} In that stage's template, declare CanarySetting.DeploymentId to a ` +
    `deployment that stays in the stack, or remove the CanarySetting block (cdkd then ` +
    `detaches it), then re-run. A stage outside this stack: ${byHand}.`
  );
}
