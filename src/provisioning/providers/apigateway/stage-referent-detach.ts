import {
  GetStageCommand,
  NotFoundException,
  UpdateStageCommand,
} from '@aws-sdk/client-api-gateway';
import type { APIGatewayClient, GetStageCommandOutput } from '@aws-sdk/client-api-gateway';
import type { ApiGatewayV2Client } from '@aws-sdk/client-apigatewayv2';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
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

/** The key naming a stage's API. Only a WebSocket API's stage takes a client certificate in V2. */
const STAGE_API_KEYS = {
  'AWS::ApiGateway::Stage': 'RestApiId',
  'AWS::ApiGatewayV2::Stage': 'ApiId',
} as const;

interface HoldingStage {
  readonly logicalId: string;
  readonly resourceType: keyof typeof STAGE_API_KEYS;
  readonly apiId: string;
  readonly stageName: string;
}

/** This stack's stages that could keep the reference: their template declares none. */
export function stackStagesNotDeclaring(referent: StageReferent): HoldingStage[] {
  const view = getStackRecords();
  if (view === undefined) return [];
  const stages: HoldingStage[] = [];
  for (const [logicalId, record] of view.live()) {
    if (!Object.hasOwn(STAGE_API_KEYS, record.resourceType)) continue;
    const resourceType = record.resourceType as HoldingStage['resourceType'];
    const apiId = record.properties?.[STAGE_API_KEYS[resourceType]];
    if (typeof apiId !== 'string') continue;
    if (
      referent.kind !== 'certificate' &&
      (resourceType !== 'AWS::ApiGateway::Stage' || apiId !== referent.restApiId)
    ) {
      continue;
    }
    if (record.properties[KINDS[referent.kind].key] !== undefined) continue;
    // A Cloud Control record's id is `<apiId>|<stageName>`, an SDK provider's the bare name.
    const stageName = record.physicalId.slice(record.physicalId.lastIndexOf('|') + 1);
    stages.push({ logicalId, resourceType, apiId, stageName });
  }
  return stages;
}

interface StageCalls {
  readonly held: () => Promise<string | undefined>;
  readonly detach: () => Promise<void>;
}

function restStageCalls(
  client: APIGatewayClient,
  referent: StageReferent,
  stage: HoldingStage
): StageCalls {
  const address = { restApiId: stage.apiId, stageName: stage.stageName };
  const { detach } = STAGE_REFERENTS[KINDS[referent.kind].key];
  return {
    held: async () => liveHeldId(referent.kind, await client.send(new GetStageCommand(address))),
    detach: async () => {
      await client.send(new UpdateStageCommand({ ...address, patchOperations: [{ ...detach }] }));
    },
  };
}

async function webSocketStageCalls(
  client: ApiGatewayV2Client,
  stage: HoldingStage
): Promise<StageCalls> {
  const { GetStageCommand: GetV2StageCommand, UpdateStageCommand: UpdateV2StageCommand } =
    await import('@aws-sdk/client-apigatewayv2');
  const address = { ApiId: stage.apiId, StageName: stage.stageName };
  return {
    held: async () => (await client.send(new GetV2StageCommand(address))).ClientCertificateId,
    detach: async () => {
      await client.send(new UpdateV2StageCommand({ ...address, ClientCertificateId: '' }));
    },
  };
}

/** Each SDK package has its own class of this name. */
const isNotFound = (error: unknown): boolean =>
  error instanceof Error && error.name === 'NotFoundException';

async function detachStage(
  calls: StageCalls,
  referent: StageReferent,
  stage: HoldingStage,
  log: { warn(message: string): void }
): Promise<boolean> {
  const { key, referent: what } = KINDS[referent.kind];
  try {
    // The record can be older than an edit made outside cdkd, so the live stage decides.
    if ((await calls.held()) !== referent.id) return false;
  } catch (error) {
    if (isNotFound(error)) return true;
    log.warn(
      `${stage.logicalId} (${stage.resourceType}): could not read its live ` +
        `${referent.kind === 'canary' ? 'canary' : what}, so cdkd does not detach it.`
    );
    return false;
  }
  throwIfDeadlineExpired();
  try {
    await calls.detach();
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return true;
  }
  getStackRecords()?.recordObservedDropped?.(stage.logicalId, key);
  log.warn(
    `${stage.logicalId} (${stage.resourceType}): detached its ${key} so the ${what} ` +
      `removed from the stack can be deleted (its template declares none).`
  );
  return true;
}

async function webSocketClient(client: APIGatewayClient): Promise<ApiGatewayV2Client> {
  const { ApiGatewayV2Client } = await import('@aws-sdk/client-apigatewayv2');
  return new ApiGatewayV2Client({
    ...ambientClientDefaults(),
    region: await client.config.region(),
  });
}

export async function detachStackStages(
  client: APIGatewayClient,
  referent: StageReferent,
  log: { warn(message: string): void }
): Promise<number> {
  let detached = 0;
  let v2Client: ApiGatewayV2Client | undefined;
  try {
    for (const stage of stackStagesNotDeclaring(referent)) {
      const turn = stageTurns.join(new Set([`${stage.apiId}|${stage.stageName}`]));
      try {
        await turn.ahead;
        throwIfDeadlineExpired();
        const calls =
          stage.resourceType === 'AWS::ApiGateway::Stage'
            ? restStageCalls(client, referent, stage)
            : await webSocketStageCalls((v2Client ??= await webSocketClient(client)), stage);
        throwIfDeadlineExpired();
        if (await detachStage(calls, referent, stage, log)) detached++;
      } finally {
        turn.leave();
      }
    }
  } finally {
    v2Client?.destroy();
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
      `${notDetached} Clear that stage's clientCertificateId (REST API: aws apigateway ` +
      `update-stage --rest-api-id API_ID --stage-name STAGE_NAME --patch-operations ` +
      `op=replace,path=/clientCertificateId,value=; WebSocket API: aws apigatewayv2 ` +
      `update-stage --api-id API_ID --stage-name STAGE_NAME --client-certificate-id ""; ` +
      `with API_ID and STAGE_NAME replaced), or declare the empty value in its template, then ` +
      `re-run.`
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
