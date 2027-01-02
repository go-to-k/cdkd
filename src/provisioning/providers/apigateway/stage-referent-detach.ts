import {
  GetStageCommand,
  NotFoundException,
  UpdateStageCommand,
} from '@aws-sdk/client-api-gateway';
import type { APIGatewayClient, GetStageCommandOutput } from '@aws-sdk/client-api-gateway';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { KeyedLine } from '../../keyed-line.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { STAGE_REFERENTS } from './removal-restore.js';
import { isPlainObjectBlock } from './shared.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * Detach a kept reference only from this stack's stages that hold it live and whose
 * template declares none.
 */

export type StageReferent =
  | { readonly kind: 'certificate'; readonly id: string }
  | ApiScopedReferent;

type ApiScopedReferent = {
  readonly kind: 'canary' | 'documentation';
  readonly id: string;
  readonly restApiId: string;
};

const KINDS = {
  certificate: { key: 'ClientCertificateId', referent: 'client certificate' },
  canary: { key: 'CanarySetting', referent: 'canary deployment' },
  documentation: { key: 'DocumentationVersion', referent: 'documentation version' },
} as const;

function liveHeldId(kind: StageReferent['kind'], live: GetStageCommandOutput): string | undefined {
  if (kind === 'certificate') return live.clientCertificateId;
  return kind === 'canary' ? live.canarySettings?.deploymentId : live.documentationVersion;
}

/** Two patches of one stage at once make API Gateway refuse one of them. */
const stageTurns = new KeyedLine();

const CERT_REFUSAL =
  /Cannot delete client certificate\. Certificate ID '[^']+', is referenced in stage ([A-Za-z0-9_-]+)\./;
const CANARY_REFUSAL =
  /Active stages with canary settings pointing to this deployment must be moved or deleted/;
const DOCUMENTATION_REFUSAL =
  /Cannot delete documentation version because there are API Stages associated with it/;

export function stageReferenceRefusal(
  error: unknown,
  kind: StageReferent['kind']
): { stageName?: string } | undefined {
  const text = error instanceof Error ? error.message : undefined;
  if (text === undefined) return undefined;
  if (kind === 'canary') return CANARY_REFUSAL.test(text) ? {} : undefined;
  if (kind === 'documentation') return DOCUMENTATION_REFUSAL.test(text) ? {} : undefined;
  const match = CERT_REFUSAL.exec(text);
  return match === null ? undefined : { stageName: match[1]! };
}

interface HoldingStage {
  readonly logicalId: string;
  readonly restApiId: string;
  readonly stageName: string;
}

/** This stack's stages that could keep the reference: their template declares none. */
export function stackStagesNotDeclaring(referent: StageReferent): HoldingStage[] {
  const view = getStackRecords();
  if (view === undefined) return [];
  const stages: HoldingStage[] = [];
  for (const [logicalId, record] of view.live()) {
    if (record.resourceType !== 'AWS::ApiGateway::Stage') continue;
    const restApiId = record.properties?.['RestApiId'];
    if (typeof restApiId !== 'string') continue;
    if (referent.kind !== 'certificate' && restApiId !== referent.restApiId) continue;
    if (record.properties[KINDS[referent.kind].key] !== undefined) continue;
    // A Cloud Control record's id is `<restApiId>|<stageName>`, an SDK provider's the bare name.
    const stageName = record.physicalId.slice(record.physicalId.lastIndexOf('|') + 1);
    stages.push({ logicalId, restApiId, stageName });
  }
  return stages;
}

async function detachStage(
  client: APIGatewayClient,
  referent: StageReferent,
  stage: HoldingStage,
  log: { warn(message: string): void }
): Promise<boolean> {
  const { key, referent: what } = KINDS[referent.kind];
  const address = { restApiId: stage.restApiId, stageName: stage.stageName };
  try {
    // The record can be older than an edit made outside cdkd, so the live stage decides.
    const live = await client.send(new GetStageCommand(address));
    if (liveHeldId(referent.kind, live) !== referent.id) return false;
  } catch (error) {
    if (error instanceof NotFoundException) return true;
    log.warn(
      `${stage.logicalId} (AWS::ApiGateway::Stage): could not read its live ` +
        `${referent.kind === 'canary' ? 'canary' : what}, so cdkd does not detach it.`
    );
    return false;
  }
  throwIfDeadlineExpired();
  try {
    await client.send(
      new UpdateStageCommand({ ...address, patchOperations: [{ ...STAGE_REFERENTS[key].detach }] })
    );
  } catch (error) {
    if (!(error instanceof NotFoundException)) throw error;
    return true;
  }
  getStackRecords()?.recordObservedDropped?.(stage.logicalId, key);
  log.warn(
    `${stage.logicalId} (AWS::ApiGateway::Stage): detached its ${key} so the ${what} ` +
      `removed from the stack can be deleted (its template declares none).`
  );
  return true;
}

export async function detachStackStages(
  client: APIGatewayClient,
  referent: StageReferent,
  log: { warn(message: string): void }
): Promise<number> {
  let detached = 0;
  for (const stage of stackStagesNotDeclaring(referent)) {
    const turn = stageTurns.join(new Set([`${stage.restApiId}|${stage.stageName}`]));
    try {
      await turn.ahead;
      throwIfDeadlineExpired();
      if (await detachStage(client, referent, stage, log)) detached++;
    } finally {
      turn.leave();
    }
  }
  // The caller sends the delete again on this answer.
  throwIfDeadlineExpired();
  return detached;
}

/**
 * The record can be older than an edit made outside cdkd: a setting the stage no longer holds as
 * recorded, or that cannot be read, stays as it is, and a refused delete decides.
 */
export async function withMovedReferentsKept(
  client: APIGatewayClient,
  address: { restApiId: string; stageName: string },
  desired: Record<string, unknown>,
  previousProperties: Readonly<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const leaving = (Object.keys(KINDS) as Array<StageReferent['kind']>).filter(
    (kind) =>
      desired[KINDS[kind].key] === undefined && previousProperties[KINDS[kind].key] !== undefined
  );
  if (leaving.length === 0) return desired;
  let live: GetStageCommandOutput | undefined;
  try {
    live = await client.send(new GetStageCommand(address));
  } catch (error) {
    // Unchanged, the update is sent and reports the missing stage.
    if (error instanceof NotFoundException) return desired;
  }
  throwIfDeadlineExpired();
  const kept = { ...desired };
  for (const kind of leaving) {
    const { key } = KINDS[kind];
    const previous = previousProperties[key];
    const recorded =
      kind === 'canary' && isPlainObjectBlock(previous) ? previous['DeploymentId'] : previous;
    if (live === undefined || liveHeldId(kind, live) !== recorded) kept[key] = previous;
  }
  return kept;
}

function stackDeclaresCanaryOn(referent: ApiScopedReferent): boolean {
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
    refusal.stageName !== undefined
      ? `stage ${refusal.stageName}`
      : referent.kind === 'canary'
        ? 'a stage with a canary'
        : 'a stage';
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
  if (referent.kind === 'documentation') {
    const detach = aws`aws apigateway update-stage --rest-api-id ${referent.restApiId} --stage-name STAGE_NAME --patch-operations op=replace,path=/documentationVersion,value=`;
    return (
      `${notDetached} Find the stage whose documentationVersion is this version ` +
      `(${find.render()}) and clear it (${detach.render()}, with STAGE_NAME replaced)` +
      (options.stackDestroy === true
        ? ', then re-run.'
        : `, or remove DocumentationVersion from its template if it is a stage of this stack ` +
          `(cdkd then detaches it), then re-run.`)
    );
  }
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
