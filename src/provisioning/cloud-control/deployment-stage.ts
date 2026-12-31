import { isDeepStrictEqual } from 'node:util';
import type { APIGatewayClient, PatchOperation, Stage } from '@aws-sdk/client-api-gateway';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { parsePointer } from '../cc-patch-model.js';
import {
  buildMethodSettingsPatchOps,
  isPlainObjectBlock,
  METHOD_SETTING_PATCH_FIELDS,
  methodSettingKey,
  normalizeAccessLogDestinationArn,
  sameMethodSettingKey,
  type CfnStageMethodSetting,
} from '../providers/apigateway/shared.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import { refuseMasked } from './service-api-update.js';
import type { TypeTagsInput } from './service-tag-types.js';
import { sendMarked } from './service-tags.js';

/**
 * A deployment that declares `StageName` makes the stage and owns its settings. Cloud Control refuses
 * every update of it: `StageName` is write-only, so each patch names it, and the handler takes that
 * for a change. Without it the handler answers success and keeps what the new settings leave out.
 */
export const DEPLOYMENT_TYPE = 'AWS::ApiGateway::Deployment';

type Bag = Readonly<Record<string, unknown>>;

const bagOf = (value: unknown): Bag => (isPlainObjectBlock(value) ? value : {});
const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
const tagsOf = (settings: Bag): Map<string, string> =>
  new Map(
    listOf<{ Key: string; Value: string }>(settings['Tags']).map((t) => [t.Key, String(t.Value)])
  );

const SCALARS: ReadonlyArray<readonly [name: string, path: string]> = [
  ['Description', '/description'],
  ['TracingEnabled', '/tracingEnabled'],
  ['CacheClusterEnabled', '/cacheClusterEnabled'],
  ['CacheClusterSize', '/cacheClusterSize'],
  ['ClientCertificateId', '/clientCertificateId'],
  ['DocumentationVersion', '/documentationVersion'],
];

/** The settings whose entries go when the template drops them; `Tags` has its own API. */
const ENTRIES = ['Variables', 'MethodSettings', 'Tags'] as const;
type Entries = Readonly<Record<(typeof ENTRIES)[number], readonly string[]>>;

const entriesOf = (settings: Bag): Entries => ({
  Variables: Object.keys(bagOf(settings['Variables'])),
  MethodSettings: listOf<CfnStageMethodSetting>(settings['MethodSettings']).map(methodSettingKey),
  Tags: [...tagsOf(settings).keys()],
});
const entriesHeld = (stage: Stage): Entries => ({
  Variables: Object.keys(stage.variables ?? {}),
  MethodSettings: Object.keys(stage.methodSettings ?? {}),
  Tags: Object.keys(stage.tags ?? {}).filter((key) => !key.startsWith('aws:')),
});
const mapEntries = (map: (kind: (typeof ENTRIES)[number]) => readonly string[]): Entries => ({
  Variables: map('Variables'),
  MethodSettings: map('MethodSettings'),
  Tags: map('Tags'),
});
/** The entries of `keys` that `others` names, or with `named` false does not name. */
const those = (keys: Entries, named: boolean, ...others: readonly Entries[]): Entries =>
  mapEntries((kind) => {
    const same = kind === 'MethodSettings' ? sameMethodSettingKey : (key: string) => key;
    const known = new Set(others.flatMap((other) => other[kind].map(same)));
    return keys[kind].filter((key) => known.has(same(key)) === named);
  });

/** With `~1` for each `/` of the path, as API Gateway names it: a bare one ends the key. */
function escapedSetting(setting: CfnStageMethodSetting): CfnStageMethodSetting {
  const path = (setting.ResourcePath ?? '/*').replace(/~1/g, '/').replace(/^\/+/, '');
  if (path === '' || path === '*') return { ...setting, ResourcePath: `/${path}` };
  return { ...setting, ResourcePath: `/~1${path.replace(/\//g, '~1')}` };
}

const escaped = (key: string): string => key.replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * As CloudFormation does, send every declared setting; of what the template drops, only `gone` goes.
 * The removals come first: `*\/*` holds the stage-wide throttling, cache, log and metrics settings too.
 */
export function stagePatch(
  gone: Pick<Entries, 'Variables' | 'MethodSettings'>,
  after: Bag,
  deploymentId?: string
): PatchOperation[] {
  const ops: PatchOperation[] = [
    ...gone.Variables.map((key) => ({ op: 'remove' as const, path: `/variables/${escaped(key)}` })),
    ...gone.MethodSettings.map((key) => ({ op: 'remove' as const, path: `/${key}` })),
  ];
  const set = (path: string, value: unknown): void => {
    if (value !== undefined && value !== null)
      ops.push({ op: 'replace', path, value: String(value) });
  };
  if (Object.keys(after).length > 0) set('/deploymentId', deploymentId);
  for (const [name, path] of SCALARS) set(path, after[name]);
  // The stage's own throttling, cache, log and metrics settings are those of every method.
  for (const { cfnKey, patchSuffix } of METHOD_SETTING_PATCH_FIELDS) {
    set(`/*/*/${patchSuffix}`, after[cfnKey]);
  }
  ops.push(
    ...buildMethodSettingsPatchOps(
      undefined,
      listOf<CfnStageMethodSetting>(after['MethodSettings']).map(escapedSetting)
    )
  );
  for (const [key, value] of Object.entries(bagOf(after['Variables'])))
    set(`/variables/${escaped(key)}`, value);
  const log = bagOf(after['AccessLogSetting']);
  if (typeof log['DestinationArn'] === 'string') {
    set(
      '/accessLogSettings/destinationArn',
      normalizeAccessLogDestinationArn(log['DestinationArn'])
    );
  }
  set('/accessLogSettings/format', log['Format']);
  const canary = bagOf(after['CanarySetting']);
  set('/canarySettings/percentTraffic', canary['PercentTraffic']);
  set('/canarySettings/useStageCache', canary['UseStageCache']);
  for (const [key, value] of Object.entries(bagOf(canary['StageVariableOverrides']))) {
    set(`/canarySettings/stageVariableOverrides/${escaped(key)}`, value);
  }
  return ops;
}

const STAGE_WIDE = new Set<string>(METHOD_SETTING_PATCH_FIELDS.map(({ cfnKey }) => cfnKey));

/** The settings of `old` that stay on the stage because `after` does not declare them. */
function staying(old: Bag, after: Bag, everyMethodGone: boolean): string[] {
  const byKey = (settings: Bag): Bag =>
    Object.fromEntries(
      listOf<CfnStageMethodSetting>(settings['MethodSettings']).map((setting) => [
        sameMethodSettingKey(methodSettingKey(setting)),
        setting,
      ])
    );
  const members = (was: unknown, is: unknown, path: string): string[] => {
    if (was === undefined || was === null) return [];
    if (is === undefined || is === null) return [path];
    if (!isPlainObjectBlock(was) || !isPlainObjectBlock(is)) return [];
    return Object.keys(was).flatMap((name) => members(was[name], is[name], `${path}.${name}`));
  };
  const kept = byKey(after);
  return [
    ...Object.keys(old)
      .filter((name) => !(ENTRIES as readonly string[]).includes(name))
      // `*/*` holds the stage-wide method settings, and they went with it.
      .filter((name) => !everyMethodGone || !STAGE_WIDE.has(name))
      .flatMap((name) => members(old[name], after[name], name)),
    ...Object.entries(byKey(old))
      .filter(([key]) => Object.hasOwn(kept, key))
      .flatMap(([key, setting]) => members(setting, kept[key], `MethodSettings ${key}`)),
  ];
}

/** Undefined leaves the update to Cloud Control: the deployment never made a stage. */
export async function applyDeploymentStage(
  input: TypeTagsInput
): Promise<ServiceStepResult | undefined> {
  const { logicalId, physicalId, previous, desired, context, live, warn } = input;
  const unsettled = (name: string): boolean => context?.unsettledProperties?.has(name) === true;
  // For an unsettled property `previous` can be what the failed update sent.
  const recorded = (name: string): unknown =>
    (unsettled(name) ? context?.unsettledRecordedValues?.[name] : undefined) ?? previous[name];
  const stageName = desired['StageName'];
  if (stageName === undefined && recorded('StageName') === undefined) return undefined;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, DEPLOYMENT_TYPE, logicalId, physicalId);
  };
  // A drift revert's read-back never shows the name.
  const known = recorded('StageName') ?? context?.revertTemplateProperties?.['StageName'];
  if (
    context?.recordSecretProperties?.has('StageName') ||
    mentionsMask(known) ||
    valueMentionsDynamicReference(known)
  ) {
    return fail(
      `The StageName of ${logicalId} comes from a secret, whose value can have changed since the deployment made its stage, so cdkd cannot tell which stage to update and nothing was changed. Replace the deployment: give it a new logical ID, and a StageName in plain text.`
    );
  }
  if (typeof stageName !== 'string' || known !== stageName) {
    return fail(
      `API Gateway cannot change the StageName of ${logicalId}, so nothing was changed. Restore the previous StageName, or replace the deployment: give it a new logical ID.`
    );
  }

  const settings = bagOf(desired['StageDescription']);
  const before = bagOf(previous['StageDescription']);
  const sameButForSecrets =
    context?.changedProperties?.has('StageDescription') === false &&
    onlySecretReferencesDiffer(
      desired['StageDescription'],
      previous['StageDescription'],
      context.maskSecrets
    );
  const stageChanged =
    unsettled('StageDescription') || !(isDeepStrictEqual(before, settings) || sameButForSecrets);
  const describes = input.patch.some((op) => parsePointer(op.path)?.[0] === 'Description');
  const written = [
    ...(stageChanged ? ['StageDescription'] : []),
    ...(describes ? ['Description'] : []),
  ];
  const leftOut = ['StageName', 'StageDescription'].filter(
    (name) => !written.includes(name) && desired[name] !== undefined
  );
  if (written.length === 0) return { sent: false, written, leftOut };
  refuseMasked(written, input, DEPLOYMENT_TYPE);

  const model = await live.readRequired('identify the deployment to update', true);
  const restApiId = model?.['RestApiId'];
  const deploymentId = model?.['DeploymentId'];
  const region = canonicalizeRegion((await input.region())?.trim());
  if (!region || typeof restApiId !== 'string' || typeof deploymentId !== 'string') {
    return fail(
      `Cannot identify the API and the deployment of ${logicalId}. Check them and the stack region, then retry the deploy.`
    );
  }
  const {
    APIGatewayClient,
    GetStageCommand,
    TagResourceCommand,
    UntagResourceCommand,
    UpdateDeploymentCommand,
    UpdateStageCommand,
  } = await import('@aws-sdk/client-api-gateway');
  // One client per call: an earlier call's failed attempt says nothing about the next call.
  const using = async <T>(call: (client: APIGatewayClient) => Promise<T>): Promise<T> => {
    const client = new APIGatewayClient({ ...ambientClientDefaults(), region });
    try {
      return await call(client);
    } finally {
      client.destroy();
    }
  };
  const write = (
    name: string,
    send: (client: APIGatewayClient) => Promise<unknown>,
    applied: () => void = () => undefined
  ): Promise<unknown> =>
    using((client) =>
      sendMarked(
        client,
        `the update of ${logicalId}`,
        () => send(client),
        () => {
          context?.markUnsettled?.(name);
          applied();
        }
      )
    ).finally(() => live.invalidate());
  const target = { restApiId, stageName };

  if (stageChanged) {
    const stage = await using((client) => client.send(new GetStageCommand(target)));
    const held = entriesHeld(stage);
    const wanted = entriesOf(settings);
    const extra = those(held, false, wanted);
    // After a failed update, only the record of what it added proves an entry cdkd's.
    const attempted = context?.previousIsAttempted !== undefined;
    const recovers = attempted || unsettled('StageDescription');
    const own = entriesOf(
      attempted
        ? {}
        : recovers
          ? bagOf(context?.unsettledRecordedValues?.['StageDescription'])
          : before
    );
    const proven = mapEntries((kind) => [
      ...((recovers && context?.unsettledItems?.get(`StageDescription.${kind}`)) || []),
    ]);
    const gone = those(extra, true, own, proven);
    // An update that left no mark was refused, so it set nothing.
    const refused = attempted && !unsettled('StageDescription') && context?.previousIsAttempted !== 'marks-lost'; // prettier-ignore
    const failed = [
      context?.unsettledForwardValues,
      context?.unsettledRecordedValues,
      ...(context?.sentByFailedUpdates ?? []),
    ];
    const sent = (refused ? [] : [previous, ...(recovers ? failed : [])]).map((bag) =>
      bagOf(bag?.['StageDescription'])
    );
    const unproven = those(those(extra, true, ...sent.map(entriesOf)), false, gone);
    const unsure = ENTRIES.flatMap((kind) => unproven[kind].map((key) => `${kind} ${key}`));

    const moved = stage.deploymentId !== undefined && stage.deploymentId !== deploymentId;
    const reverts = context?.desiredFromAwsReadback === true;
    if (moved && Object.keys(settings).length > 0) {
      warn(
        reverts
          ? `${logicalId}: the stage ${stageName} serves deployment ${stage.deploymentId}, not this one, and the revert leaves that. If it is wrong, point the stage to deployment ${deploymentId} yourself.`
          : `${logicalId}: the stage ${stageName} serves deployment ${stage.deploymentId}. As with CloudFormation, this update of its settings points it to this deployment again.`
      );
    }
    // Before the call, but recorded only once it can have applied.
    const adds = those(wanted, false, held);
    const added = (...kinds: (typeof ENTRIES)[number][]): void => {
      for (const kind of kinds)
        if (adds[kind].length > 0) context?.markAttempted?.(`StageDescription.${kind}`, adds[kind]);
    };
    const patchOperations = stagePatch(gone, settings, reverts ? undefined : deploymentId);
    if (patchOperations.length > 0) {
      await write(
        'StageDescription',
        (client) => client.send(new UpdateStageCommand({ ...target, patchOperations })),
        () => added('Variables', 'MethodSettings')
      );
    }
    const { partition } = derivePartitionAndUrlSuffix(region);
    const resourceArn = `arn:${partition}:apigateway:${region}::/restapis/${restApiId}/stages/${stageName}`;
    // Untag first: a key swap at the tag limit fits only after removal.
    if (gone.Tags.length > 0) {
      const tagKeys = [...gone.Tags];
      await write('StageDescription', (client) =>
        client.send(new UntagResourceCommand({ resourceArn, tagKeys }))
      );
    }
    const tags = [...tagsOf(settings)].filter(([key, value]) => stage.tags?.[key] !== value);
    if (tags.length > 0) {
      await write(
        'StageDescription',
        (client) =>
          client.send(new TagResourceCommand({ resourceArn, tags: Object.fromEntries(tags) })),
        () => added('Tags')
      );
    }
    const stays = [
      ...new Set(
        sent.flatMap((bag) => staying(bag, settings, gone.MethodSettings.includes('*/*')))
      ),
    ];
    const which = context?.replayingState === true ? 'the restored template does' : 'the template does'; // prettier-ignore
    if (stays.length > 0) {
      warn(
        `${logicalId}: the stage ${stageName} keeps its ${stays.join(', ')}, which ${which} not declare, as with CloudFormation. To change it, declare the value you want.`
      );
    }
    if (unsure.length > 0) {
      warn(
        `${logicalId}: a failed update asked for ${unsure.join(', ')} on the stage ${stageName}, but cdkd has no record that it added it, so it can be another owner's and stays. If it was there before, that update can have replaced its value, which cdkd does not know: check it. If nothing else needs it, remove it yourself.`
      );
    }
  }
  if (!describes) return { model: { ...model }, sent: true, written, leftOut };
  const value = String(desired['Description'] ?? '');
  await write('Description', (client) =>
    client.send(
      new UpdateDeploymentCommand({
        restApiId,
        deploymentId,
        patchOperations: [{ op: 'replace', path: '/description', value }],
      })
    )
  );
  return { model: { ...model, Description: value }, sent: true, written, leftOut };
}
