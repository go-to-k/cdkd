import {
  GetGraphqlApiCommand,
  UpdateGraphqlApiCommand,
  type AuthenticationType,
  type GraphqlApi,
  type UpdateGraphqlApiCommandInput,
} from '@aws-sdk/client-appsync';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import {
  firstImmutablePropertyChange,
  immutableChangeWord,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { type ShapeGuardOptions, MUTABLE_GRAPHQL_API_CONFIG_PROPERTIES } from './shared.js';
import {
  authConfigKeyFor,
  GUARDED_API_CONFIG_BLOCKS,
  missingAuthConfigs,
  unusableApiConfigBlocks,
} from './api-config.js';
import { graphqlApiConfigBlocksToCfn } from './read-state.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { AppSyncProvider } from '../appsync-provider.js';

// ─── Dispatch ─────────────────────────────────────────────────────

export async function create(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLApi':
      return this.createGraphQLApi(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::GraphQLSchema':
      return this.createGraphQLSchema(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::DataSource':
      return this.createDataSource(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::Resolver':
      return this.createResolver(logicalId, resourceType, properties, context);
    case 'AWS::AppSync::ApiKey':
      return this.createApiKey(logicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

/**
 * Update an AppSync resource in-place via the SDK's `Update*` calls.
 *
 * Per-type API path:
 *   - `GraphQLApi`   → `UpdateGraphqlApiCommand` (`Name` /
 *     `AuthenticationType` / `XrayEnabled` / `LogConfig` / the other
 *     config members) + `TagResource` / `UntagResource` for `Tags` diff.
 *   - `DataSource`   → `UpdateDataSourceCommand` (`Type` / `Description` /
 *     `ServiceRoleArn` / the per-type configs — `DynamoDBConfig` /
 *     `LambdaConfig` / `HttpConfig` / `ElasticsearchConfig` /
 *     `OpenSearchServiceConfig` / `EventBridgeConfig` /
 *     `RelationalDatabaseConfig` — / `MetricsConfig`).
 *     `ApiId` / `Name` are immutable identity fields.
 *   - `Resolver`     → `UpdateResolverCommand` (`DataSourceName` /
 *     `RequestMappingTemplate` / `ResponseMappingTemplate` / `Kind` /
 *     `PipelineConfig` / `Runtime` / `Code` / `CachingConfig` /
 *     `SyncConfig` / `MaxBatchSize` / `MetricsConfig` + the three
 *     `*S3Location` fetch-and-inline pairs). `ApiId` / `TypeName` /
 *     `FieldName` are immutable identity fields.
 *   - `ApiKey`       → `UpdateApiKeyCommand` (`Description` / `Expires`).
 *     `ApiId` is immutable; the AWS-generated key id is immutable.
 *   - `GraphQLSchema` → `StartSchemaCreationCommand` (re-upload the
 *     SDL; this is the canonical AppSync schema-update path). `ApiId`
 *     cannot move a schema to another API in place.
 *
 * Every Update* call uses `!== undefined` field gates per
 * memory rule `feedback_update_optional_field_undefined_check.md` so
 * `cdkd drift --revert` can clear a console-side ADD via an empty
 * string / 0 / false. Identity / immutable field changes throw
 * `ResourceUpdateNotSupportedError` as defense-in-depth — the deploy
 * engine's replacement-detection layer should normally route those
 * through CREATE+DELETE.
 */
export async function update(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLApi':
      // go-to-k/cdkd#8115: a drift --revert baseline omitting ApiType / Visibility.
      return warnImmutablesKeptOnRevert(
        GRAPHQL_API_IMMUTABLE_PROPERTIES,
        properties,
        previousProperties,
        context,
        { resourceType, logicalId, logger: this.logger, maskSecrets: context?.maskSecrets },
        () =>
          this.updateGraphQLApi(
            logicalId,
            physicalId,
            resourceType,
            properties,
            previousProperties,
            context
          )
      );
    case 'AWS::AppSync::GraphQLSchema':
      return this.updateGraphQLSchema(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        maskerOrIdentity(context?.maskSecrets)
      );
    case 'AWS::AppSync::DataSource':
      return this.updateDataSource(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        // Issue #2178: `applyDataSourceConfig` quotes a resolved
        // `DeltaSyncConfig` TTL back at the user, so the masker has to reach
        // it from BOTH operations. Absent means unmasked.
        maskerOrIdentity(context?.maskSecrets)
      );
    case 'AWS::AppSync::Resolver':
      return this.updateResolver(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        maskerOrIdentity(context?.maskSecrets)
      );
    case 'AWS::AppSync::ApiKey':
      return this.updateApiKey(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        maskerOrIdentity(context?.maskSecrets)
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

// ─── update helpers ────────────────────────────────────────────────

/**
 * The template-path pre-flight for `updateGraphQLApi` (issue
 * [#3740](https://github.com/go-to-k/cdkd/issues/3740)): throw the refusal a
 * template-path create raises for a malformed nested block, or return.
 *
 * It runs the SAME converters the update arms run — the ones behind
 * `applyGraphQLApiConfig` and `applyEnvironmentVariables`'s container and
 * per-key reads —
 * so each refuses exactly where its arm would warn, with the sentence a
 * template-path create throws.
 * Only a block that CHANGED from the recorded one is asked: an unchanged
 * malformed block is not a pending operation (the arm drops the WHOLE block —
 * for `AdditionalAuthenticationProviders` the whole list, even when only one
 * nested member is malformed), so refusing it would fail an update that
 * changes something else. `UpdateGraphqlApi` RESETS the omitted member
 * (measured, go-to-k/cdkd#7538), so that drop clears the live block; only a
 * record written before cdkd refused malformed blocks can hold one.
 */
export function refuseChangedMalformedGraphQLApiBlocks(
  this: AppSyncProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  logicalId: string,
  physicalId: string,
  resourceType: string
): void {
  const changed = (key: string): boolean =>
    !this.deepEqual(properties[key], previousProperties[key]);
  // The converters' own `onUnusable` seam COLLECTS the refusal instead of
  // warning: it receives the very sentence the no-callback arm would throw,
  // and no `catch` is needed to re-word it (a catch here could also capture
  // an unrelated typed throw and re-label it).
  const refusals: string[] = [];
  const guard: ShapeGuardOptions = {
    logicalId,
    onUnusable: (message: string) => refusals.push(message),
  };
  if (changed('UserPoolConfig')) {
    this.toSdkUserPoolConfig(properties['UserPoolConfig'], 'UserPoolConfig', guard);
  }
  if (changed('OpenIDConnectConfig')) {
    this.toSdkOpenIDConnectConfig(properties['OpenIDConnectConfig'], 'OpenIDConnectConfig', guard);
  }
  if (changed('LambdaAuthorizerConfig')) {
    this.toSdkLambdaAuthorizerConfig(
      properties['LambdaAuthorizerConfig'],
      'LambdaAuthorizerConfig',
      guard
    );
  }
  if (changed('AdditionalAuthenticationProviders')) {
    this.toSdkAdditionalAuthProviders(properties['AdditionalAuthenticationProviders'], guard);
  }
  if (changed('EnhancedMetricsConfig')) {
    this.toSdkEnhancedMetricsConfig(properties['EnhancedMetricsConfig'], guard);
  }
  if (changed('EnvironmentVariables')) {
    const env = this.asObject(properties['EnvironmentVariables'], 'EnvironmentVariables', guard);
    // Per-KEY values too (issue #3781): the PUT runs after `UpdateGraphqlApi`
    // has landed, so a value it cannot carry must be refused here, not there.
    for (const [key, value] of Object.entries(env ?? {})) {
      const refusal = this.environmentVariableRefusal(key, value);
      if (refusal !== undefined) refusals.push(refusal);
    }
  }
  if (refusals.length > 0) {
    throw new ProvisioningError(
      `${refusals[0]}. Nothing was applied to GraphQL API ${logicalId}; fix the template value`,
      resourceType,
      logicalId,
      physicalId
    );
  }
}

/**
 * Structural equality for the small object / array shapes that ride on
 * AppSync update inputs. `JSON.stringify` is sufficient because none of
 * these shapes contain `undefined` keys at this layer (the create /
 * readCurrentState paths filter them out).
 */
export function deepEqual(this: AppSyncProvider, a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The `name` an `UpdateGraphqlApi` that is NOT a rename must carry (the SDK
 * requires it on every call): the recorded name when it is the desired one,
 * or the desired bag carries none. Otherwise the record holds a secret
 * reference or mask whose resolved value may have rotated since, and sending
 * that value would rename the API although its template did not change, so
 * the API's live name is read instead (go-to-k/cdkd#5359).
 */
export async function unchangedGraphqlApiName(
  this: AppSyncProvider,
  apiId: string,
  resourceType: string,
  logicalId: string,
  desired: unknown,
  recorded: unknown,
  mask: MaskerFn
): Promise<string> {
  if (desired === undefined || desired === recorded) return recorded as string;
  let liveName: string | undefined;
  try {
    const resp = await this.getClient().send(new GetGraphqlApiCommand({ apiId }));
    liveName = resp.graphqlApi?.name;
  } catch (error) {
    throw this.wrapUpdateError(error, resourceType, logicalId, apiId, 'GraphqlApi', mask);
  }
  if (liveName === undefined || liveName === '') {
    throw new ProvisioningError(
      `Could not read the current name of AppSync GraphqlApi ${apiId} to update it without renaming it`,
      resourceType,
      logicalId,
      apiId
    );
  }
  return liveName;
}

/**
 * The GraphQLApi properties AWS fixes at creation, with the value AWS holds
 * when the template never declares one (measured: an API created with
 * neither reads back `GLOBAL` / `GRAPHQL`, us-east-1, 2026-12-12).
 */
export const GRAPHQL_API_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'ApiType', awsDefault: 'GRAPHQL' },
  { key: 'Visibility', awsDefault: 'GLOBAL' },
];

export async function updateGraphQLApi(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  // Read for the ORIGIN of the desired bag only (`replayingState` /
  // `desiredFromAwsReadback`): it decides whether a malformed nested block
  // refuses (a template-path update) or warns (a rollback revert or
  // `cdkd drift --revert`) — issue #3740.
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  // `ApiType` / `Visibility` have NO member on `UpdateGraphqlApi` — AWS
  // fixes both at creation. `src/analyzer/replacement-rules.ts` classifies
  // them as replacement properties so the engine routes the change through
  // CREATE+DELETE; this is defense-in-depth for the direct-update path.
  // A REMOVAL counts too (go-to-k/cdkd#8092): with no member to send, an
  // update would exit 0 while AWS keeps the value the API was created with
  // (measured live), and the record would say the key is gone.
  const moved = firstImmutablePropertyChange(
    GRAPHQL_API_IMMUTABLE_PROPERTIES,
    properties,
    previousProperties,
    context
  );
  if (moved !== undefined) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      `AWS AppSync GraphqlApi.${moved.key} is immutable — destroy + redeploy to change it (${immutableChangeWord(moved.kind)})`
    );
  }

  // The template-path half of the nested-block shape guards (issue #3740,
  // the #3728 shape), before ANY call. `applyGraphQLApiConfig` and
  // `applyEnvironmentVariables` warn-and-drop a malformed block on every
  // caller (the env-var map stays as it is live; an `UpdateGraphqlApi`
  // member left off is reset, #7538); that stays for the two
  // state-borne callers (`replayingState`, `desiredFromAwsReadback`), whose
  // bag the user cannot edit from the template. On a template-path update the
  // block is template-borne and mutable in place, so it is refused the way a
  // template-path create refuses it — and HERE, because the
  // `EnvironmentVariables` arm runs after `UpdateGraphqlApi` has landed.
  const templatePath = context?.replayingState !== true && context?.desiredFromAwsReadback !== true;
  if (templatePath) {
    this.refuseChangedMalformedGraphQLApiBlocks(
      properties,
      previousProperties,
      logicalId,
      physicalId,
      resourceType
    );
  }

  // Build UpdateGraphqlApi input only when a mutable field diffs. `Name`
  // is REQUIRED by the SDK input shape on every call, so it is sent
  // whenever the call is issued.
  //
  // Diff helpers below use explicit "is the field present on either
  // side AND do the resolved values differ?" semantics so that:
  //   - `undefined -> undefined` does NOT fire an update (the M1 fix
  //     against firing UpdateGraphqlApi on every redeploy of an API
  //     that never set XrayEnabled);
  //   - `defined -> undefined` (= the user removed the field from the
  //     template, or `cdkd drift --revert` is clearing a console add)
  //     DOES fire an update so the clearing side effect lands on AWS.
  const newAuthType = properties['AuthenticationType'] as AuthenticationType | undefined;
  const oldAuthType = previousProperties['AuthenticationType'] as AuthenticationType | undefined;
  const newXray = properties['XrayEnabled'] as boolean | undefined;
  const oldXray = previousProperties['XrayEnabled'] as boolean | undefined;
  const newLog = properties['LogConfig'] as Record<string, unknown> | undefined;
  const oldLog = previousProperties['LogConfig'] as Record<string, unknown> | undefined;

  const hasXrayDiff =
    ('XrayEnabled' in properties || 'XrayEnabled' in previousProperties) && newXray !== oldXray;
  const hasAuthDiff =
    ('AuthenticationType' in properties || 'AuthenticationType' in previousProperties) &&
    newAuthType !== oldAuthType;
  const hasLogDiff =
    ('LogConfig' in properties || 'LogConfig' in previousProperties) &&
    !this.deepEqual(newLog, oldLog);
  // The remaining mutable members of UpdateGraphqlApi. Same
  // present-on-either-side-AND-differs semantics as the three above, so a
  // REMOVAL still fires the call and reaches the reset sentinels in
  // `applyGraphQLApiConfig`.
  const hasConfigDiff = MUTABLE_GRAPHQL_API_CONFIG_PROPERTIES.some(
    (key) =>
      (key in properties || key in previousProperties) &&
      !this.deepEqual(properties[key], previousProperties[key])
  );
  // A rename is an in-place `UpdateGraphqlApi`: the API id and every child
  // keyed by it stay, as CloudFormation renames it (go-to-k/cdkd#5359,
  // measured: same API id, new name). Name is required, so a desired bag
  // without one keeps the recorded name rather than diffing.
  //
  // A secret-derived name is recorded as its `{{resolve:...}}` reference (or
  // `***`) and handed here resolved, so the two bags always differ. The
  // deploy's `changedProperties` compares the templates as written, so a
  // secret rotated under an unchanged reference is no rename there, as in
  // CloudFormation, which re-resolves only when the reference changes. The
  // one exception is an update the engine forces with nothing changed (a
  // `reput`), which names every key: the call then carries the resolved name,
  // the one the template asks for. Other callers (a rollback revert,
  // `drift --revert`) hand comparable bags. This type stays out of
  // `CHANGED_PROPERTIES_CONSUMER_TYPES` on purpose: an unconfirmed `NoEcho`
  // name then stays in the set and is re-sent as the same name, a harmless
  // no-op, rather than costing a readback on every deploy.
  const hasNameDiff =
    properties['Name'] !== undefined &&
    (context?.changedProperties !== undefined
      ? context.changedProperties.has('Name')
      : properties['Name'] !== previousProperties['Name']);
  const wantUpdate = hasNameDiff || hasAuthDiff || hasXrayDiff || hasLogDiff || hasConfigDiff;

  // go-to-k/cdkd#7538: an `AuthenticationType` without the config block it
  // needs (primary or additional) is refused by AppSync, and fails
  // CloudFormation's deploy. A template path refuses it here, before any call.
  // A state-borne bag (a rollback revert, `drift --revert`) keeps the recorded
  // block instead, since `UpdateGraphqlApi` resets whatever it omits.
  let sent = properties;
  if (wantUpdate) {
    const missing = missingAuthConfigs(properties);
    if (missing.gaps.length > 0 && templatePath) {
      throw new ProvisioningError(
        `AppSync GraphqlApi ${logicalId}: ${missing.gaps.join('; ')}, which the template does ` +
          'not declare — AppSync refuses the update without it, as CloudFormation does. ' +
          'Nothing was applied; restore the config block or change the AuthenticationType',
        resourceType,
        logicalId,
        physicalId
      );
    }
    if (missing.gaps.length > 0) {
      sent = keepRecordedAuthConfigs(properties, previousProperties, missing, (message) =>
        this.logger.warn(`AppSync GraphqlApi ${logicalId}: ${message}`)
      );
    }
  }

  if (wantUpdate) {
    const input: UpdateGraphqlApiCommandInput = {
      apiId: physicalId,
      // Name is required by the SDK input: the desired name on a rename,
      // otherwise the name the API already has.
      name: hasNameDiff
        ? (properties['Name'] as string)
        : await this.unchangedGraphqlApiName(
            physicalId,
            resourceType,
            logicalId,
            properties['Name'],
            previousProperties['Name'],
            maskerOrIdentity(context?.maskSecrets)
          ),
      // authenticationType is required by the SDK input shape; carry the
      // existing value through when the diff didn't include it so the
      // call shape is always valid.
      authenticationType: (newAuthType ?? oldAuthType ?? 'API_KEY') as AuthenticationType,
    };
    // `UpdateGraphqlApi` REPLACES every member, so an omitted one is reset
    // (measured, go-to-k/cdkd#7538). A removed `XrayEnabled` is sent as the
    // `false` that reset lands on, CloudFormation's end state too.
    if (newXray !== undefined) input.xrayEnabled = newXray;
    else if (oldXray !== undefined) input.xrayEnabled = false;
    // A removed `LogConfig` is OMITTED: that leaves the API with no log
    // config at all, as CloudFormation's removal does (#7538; a
    // `FieldLogLevel: NONE` block would keep one). go-to-k/cdkd#7027: the
    // read-back spells "no logging" as an EMPTY `LogConfig`, which
    // `drift --revert` hands back as the desired block; it means none too.
    const sentLog = isEmptyLogConfig(newLog) ? undefined : newLog;
    if (sentLog !== undefined) {
      input.logConfig = {
        cloudWatchLogsRoleArn: sentLog['CloudWatchLogsRoleArn'] as string,
        fieldLogLevel: sentLog['FieldLogLevel'] as 'NONE' | 'ERROR' | 'ALL',
        excludeVerboseContent: sentLog['ExcludeVerboseContent'] as boolean | undefined,
      };
    }
    this.applyGraphQLApiConfig(input, sent, {
      forUpdate: true,
      previousProperties,
      logicalId,
      // An UPDATE's desired bag is a STATE record whenever the rollback
      // executor or `drift --revert` replays it, so a malformed nested block
      // warns rather than making the resource un-rollbackable. On a
      // template-path update a CHANGED malformed block never gets here
      // (`refuseChangedMalformedGraphQLApiBlocks` refused it above); what
      // still warns there is an UNCHANGED one. Either way the block is sent
      // as it is LIVE, below.
      shapeGuard: {
        logicalId,
        onUnusable: (message: string) => this.logger.warn(`${message} (keeping the live value)`),
      },
    });
    // go-to-k/cdkd#7538: `UpdateGraphqlApi` resets a member it is not sent, so
    // the unusable block the call above left off would be CLEARED. Send the
    // live block instead (none live: nothing to clear). A state-borne update
    // records it; a template-path one keeps recording the template's block, so
    // the next deploy sees no change rather than refusing it as one.
    const unusable = unusableApiConfigBlocks.call(this, sent);
    if (unusable.length > 0) {
      let live: GraphqlApi | undefined;
      try {
        live = (await this.getClient().send(new GetGraphqlApiCommand({ apiId: physicalId })))
          .graphqlApi;
      } catch (error) {
        throw this.wrapUpdateError(
          error,
          resourceType,
          logicalId,
          physicalId,
          'GraphqlApi',
          maskerOrIdentity(context?.maskSecrets)
        );
      }
      if (live === undefined) {
        throw new ProvisioningError(
          `Could not read AppSync GraphqlApi ${physicalId} to keep its live ${unusable.join(', ')}`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      const liveCfn = graphqlApiConfigBlocksToCfn.call(this, live);
      const recorded: Record<string, unknown> = { ...sent };
      for (const key of unusable) {
        const member = GUARDED_API_CONFIG_BLOCKS[key];
        if (live[member] !== undefined) {
          (input as unknown as Record<string, unknown>)[member] = live[member];
          recorded[key] = liveCfn[key];
        } else {
          delete recorded[key];
        }
      }
      if (!templatePath) sent = recorded;
    }
    try {
      await this.getClient().send(new UpdateGraphqlApiCommand(input));
    } catch (error) {
      throw this.wrapUpdateError(
        error,
        resourceType,
        logicalId,
        physicalId,
        'GraphqlApi',
        maskerOrIdentity(context?.maskSecrets)
      );
    }
  }

  // Separate API pair — diffs itself, so it runs whether or not the
  // UpdateGraphqlApi call above fired.
  const envRecord = await this.applyEnvironmentVariables(
    physicalId,
    resourceType,
    logicalId,
    properties,
    previousProperties,
    false,
    maskerOrIdentity(context?.maskSecrets)
  );

  // Tags diff via TagResource / UntagResource. The API key is the
  // GraphqlApi ARN — recover it from a GetGraphqlApi call.
  await this.applyTagDiff(
    physicalId,
    resourceType,
    logicalId,
    previousProperties['Tags'],
    properties['Tags'],
    maskerOrIdentity(context?.maskSecrets)
  );

  // `attributes` is deliberately OMITTED, not `{}`: the deploy engine
  // treats a PRESENT attributes object as authoritative
  // (`result.attributes ?? currentResource.attributes`), so returning an
  // empty one WIPES the create-time ApiId / Arn / GraphQLUrl and every
  // later `Fn::GetAtt` degrades to the physical-id fallback — observed
  // live: the stack's GraphQLApiUrl output broke on the first in-place
  // update of the API.
  return {
    physicalId,
    wasReplaced: false,
    // A skipped env-var PUT (a state-borne caller's malformed map) records
    // what AWS still holds, not the map it could not send; a kept auth config
    // (#7538) records the block that went out.
    ...(envRecord
      ? { effectiveProperties: this.withEnvironmentVariablesRecord(sent, envRecord) }
      : sent !== properties && { effectiveProperties: sent }),
  };
}

/**
 * A state-borne desired bag naming an `AuthenticationType` without its config
 * block (go-to-k/cdkd#7538): fill it from the RECORDED block, since
 * `UpdateGraphqlApi` resets what it omits and AppSync refuses the call without
 * it. Only the missing block is filled — the primary one, or an additional
 * entry's from the only recorded entry of the same `AuthenticationType` — so every
 * other member of the desired bag, and every other entry of its list, is sent
 * as desired. A recorded block that is not an object, or holds a `***` mask
 * (a NoEcho value the previous side may still carry), is never sent: the bag
 * then goes out as is and AppSync refuses it.
 */
function keepRecordedAuthConfigs(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  missing: ReturnType<typeof missingAuthConfigs>,
  warn: (message: string) => void
): Record<string, unknown> {
  const kept: Record<string, unknown> = { ...properties };
  let keptAny = false;
  const usable = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) && !holdsMaskLeaf(value);
  if (missing.primaryKey !== undefined) {
    const key = missing.primaryKey;
    if (usable(previousProperties[key])) {
      kept[key] = structuredClone(previousProperties[key]);
      keptAny = true;
      warn(
        `the desired state has no ${key} for its AuthenticationType; keeping the recorded ${key}`
      );
    } else {
      warn(
        `the desired state has no ${key} for its AuthenticationType and no usable one is recorded`
      );
    }
  }
  // A CFn-shaped bag patch, converted member by member later (`toSdkAdditionalAuthProviders`).
  const listKey = 'AdditionalAuthenticationProviders';
  const desiredList: unknown = properties[listKey];
  if (missing.additional && Array.isArray(desiredList)) {
    const previousList: unknown = previousProperties[listKey];
    const recordedEntries = (Array.isArray(previousList) ? previousList : []).filter(
      (entry: unknown): entry is Record<string, unknown> =>
        entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    );
    const filled = desiredList.map((entry: unknown, index: number) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const cfn = entry as Record<string, unknown>;
      const key = authConfigKeyFor(cfn['AuthenticationType']);
      if (key === undefined || cfn[key] != null) return entry;
      // Only from the ONE recorded entry of that type: with two or more (two
      // OIDC issuers), any pick — the same index included, since the forward
      // change may have inserted one — could trust the issuer the revert drops.
      const candidates = recordedEntries.filter(
        (r) => r['AuthenticationType'] === cfn['AuthenticationType']
      );
      const source = candidates.length === 1 ? candidates[0] : undefined;
      if (source === undefined || !usable(source[key])) {
        warn(
          `AdditionalAuthenticationProviders[${index}] has no ${key} and no single usable one is recorded`
        );
        return entry;
      }
      keptAny = true;
      warn(
        `AdditionalAuthenticationProviders[${index}] has no ${key}; keeping the recorded ${key}`
      );
      return { ...cfn, [key]: structuredClone(source[key]) };
    });
    kept[listKey] = filled;
  }
  return keptAny ? kept : properties;
}

/** A `LogConfig` that holds nothing: absent, or the read-back's `{}` (#7027). */
function isEmptyLogConfig(log: Record<string, unknown> | undefined): boolean {
  return (
    log === undefined || (typeof log === 'object' && log !== null && Object.keys(log).length === 0)
  );
}
