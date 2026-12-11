import type { AttributeDefinition, KeySchemaElement } from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { ttlEnableWithoutNameRefusal } from '../../dynamodb-ttl.js';
import { generatedNameFor } from '../../resource-name.js';
import {
  configBooleanRefusal,
  readConfigString,
  replayWarn,
  requireConfigString,
} from '../../config-shape.js';
import type { CreateContext } from '../../../types/resource.js';
import type { CfnTagEntry } from '../../tag-list.js';
import {
  refuseMalformedReplicaTags,
  disassociationProtectionRefusal,
  replicaSettingsShapeRefusal,
} from './replica-shape.js';
import { unusableGlobalSecondaryIndexes } from './gsi.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/**
 * The refusal `create()` throws for a per-replica settings refusal, from the
 * pre-flight's region-free half and `create()`'s region half alike.
 */
export function wrapReplicaSettingsError(
  mask: (text: string) => string,
  logicalId: string,
  resourceType: string,
  refusal: string
): ProvisioningError {
  return new ProvisioningError(
    mask(
      `AWS::DynamoDB::GlobalTable ${logicalId}: ${refusal}. Nothing was ` +
        `created; fix the template value`
    ),
    resourceType,
    logicalId
  );
}

/** What `createPreflight` read off the bag, for `create()` to use. */
export interface GlobalTableCreatePreflight {
  desiredReplicaTags: Map<Record<string, unknown>, CfnTagEntry[]>;
  tableName: string;
  keySchema: KeySchemaElement[];
  attributeDefinitions: AttributeDefinition[];
  billingMode: string;
  billingModeSubstituted: boolean;
  billingModeAbsentOnReplay: boolean;
  /** The `StreamSpecification` read, when one is declared (`!= null`). */
  stream: { viewType: string; substituted: boolean } | undefined;
}

/**
 * `create()`'s pre-flight: the checks it makes on the bag before it reads
 * the client's region, run before a destroy-then-create replacement's delete
 * too (`refuseCreate`, go-to-k/cdkd#7627), in `create()`'s own order. The
 * region-free refusals that follow it in `create()` (the GSI shape, the
 * `SSEEnabled` read, the per-replica settings blocks) run here too, in order.
 * What needs the region (a cross-region create's replica `ResourcePolicy`,
 * the local replica's GSI capacity) runs after that read, in
 * `createRequestPlan`: a synchronous pre-flight cannot read it, so a
 * replacement awaits it through `refuseCreateAfterReads` (go-to-k/cdkd#7632).
 */
export function createPreflight(
  this: DynamoDBGlobalTableProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): GlobalTableCreatePreflight {
  // The same masked sinks `create()` logs through (issue #2177).
  const log = this.operationSinks(context, [
    [properties['TableName'], properties['TableName'] as string | undefined],
  ]);
  const warn = log.warn;
  // go-to-k/cdkd#3994: a malformed `Replicas[].Tags` is refused before any call.
  const desiredReplicaTags = refuseMalformedReplicaTags(properties, resourceType, logicalId);
  // go-to-k/cdkd#5570: a `Replicas[].DisassociationProtectionEnabled` that is
  // not a boolean is refused before any call; a state replay warns and
  // leaves that replica's protection as AWS has it.
  const disassociationRefusal = disassociationProtectionRefusal(properties, undefined, logicalId);
  if (disassociationRefusal !== undefined) {
    if (context?.replayingState !== true) {
      throw new ProvisioningError(log.mask(disassociationRefusal), resourceType, logicalId);
    }
    warn(`${disassociationRefusal} Proceeding: this create replays a cdkd state record.`);
  }

  const tableName =
    (properties['TableName'] as string | undefined) ||
    generatedNameFor('AWS::DynamoDB::GlobalTable', logicalId);
  const keySchema = properties['KeySchema'] as KeySchemaElement[] | undefined;
  const attributeDefinitions = properties['AttributeDefinitions'] as
    | AttributeDefinition[]
    | undefined;

  if (!keySchema) {
    throw new ProvisioningError(
      `KeySchema is required for DynamoDB GlobalTable ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  if (!attributeDefinitions) {
    throw new ProvisioningError(
      `AttributeDefinitions is required for DynamoDB GlobalTable ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  // GlobalTable defaults to PAY_PER_REQUEST in CDK; respect explicit override.
  //
  // Guarded per issue #1513 — the last top-level `?? 'default'` site that
  // issue left open, because this file was owned by a parallel lane when the
  // rest shipped. `BillingMode` is ENUM-valued, so it does NOT take
  // `coerceNumber`: a number here is a template bug, not the unquoted-YAML
  // scalar CFn coerces. And the default it silently substitutes is the
  // consequential one — a `BillingMode: null` (or an intrinsic the resolver
  // could not resolve) on a template that says PROVISIONED would create an
  // ON-DEMAND table, with every `ProvisionedThroughput` block below dropped
  // by the billing gate and only a diagnostic to show for it.
  //
  // Wrapped the same way the `StreamSpecification` guard below is: the read
  // sits OUTSIDE `create()`'s try, so an unwrapped throw would escape untyped
  // into the deploy engine's retry loop.
  //
  // When the replay downgrade DOES fire, the substituted mode is what goes on
  // the wire, so it is what state must record (issue #1683, the #1653 sibling
  // for this arm): the table really is created PAY_PER_REQUEST, and recording
  // the malformed declared value instead leaves permanent phantom drift no
  // `--revert` can clear. Composed onto `replayWarn`'s own callback rather
  // than replacing it, and only when that callback EXISTS, so a template-path
  // create keeps refusing — the single-call-site exception `.claude/rules/
  // providers.md` licenses for a read of KNOWN warn-and-DEFAULT class.
  let billingMode: string;
  let billingModeSubstituted = false;
  let billingModeAbsentOnReplay = false;
  try {
    const billingReplayWarn = replayWarn(log, context).onUnusable;
    billingMode = requireConfigString(
      properties['BillingMode'],
      'PAY_PER_REQUEST',
      'AWS::DynamoDB::GlobalTable BillingMode',
      billingReplayWarn
        ? {
            onUnusable: (message) => {
              billingModeSubstituted = true;
              billingReplayWarn(message);
            },
          }
        : {}
    );
    // An ABSENT value is not malformed, so neither the refusal nor
    // `replayWarn` fires and PAY_PER_REQUEST applies silently. On a REPLAY
    // that absence can be one this provider's own update-path arm produced —
    // it DROPS the key when the record had none rather than inventing one —
    // so announce it, per `.claude/rules/providers.md`: a drop is only honest
    // while something still says so. `LambdaUrlProvider.create` carries the
    // same announcement for the same reason. A template-path create with a
    // legitimately absent `BillingMode` stays silent, since there the default
    // IS the declared intent.
    //
    // This is noisier than the Lambda URL precedent and that is accepted, not
    // overlooked: there the silent default is a PUBLIC function URL, here it
    // is `PAY_PER_REQUEST`, which is also CDK's own default — so most replays
    // this fires on are benign. It stays a warn because the alternative is a
    // drop nothing announces, and the one case it is NOT benign (a record
    // that lost the key while AWS holds PROVISIONED — issue #1733) is
    // invisible from here.
    if (billingReplayWarn && properties['BillingMode'] === undefined) {
      // The create resolves to PAY_PER_REQUEST here too, so the SAME capacity
      // blocks go unsent as in the substitute arm below (issue #1726 review).
      // Only the STRIP is shared: this arm deliberately does NOT record a
      // `BillingMode`, because whether an absent recorded mode may be
      // materialized is issue #1733's question, not this one's.
      billingModeAbsentOnReplay = true;
      warn(
        `AWS::DynamoDB::GlobalTable ${logicalId}: the state record declares no BillingMode, ` +
          `so this replay creates the table PAY_PER_REQUEST. If it was PROVISIONED, set the ` +
          `mode in the template and redeploy.`
      );
    }
  } catch (error) {
    // A cdkd-authored refusal: masked, never stamped (`wrapMaskedAwsError` is
    // for relayed AWS text only).
    throw new ProvisioningError(
      log.mask(describeAwsFailure(error).detail),
      resourceType,
      logicalId,
      undefined,
      error instanceof Error ? error : undefined
    );
  }

  // `!= null` rather than a truthiness gate: `StreamSpecification: ''` is
  // exactly the malformed shape `readConfigString` exists to refuse, and a
  // falsy gate would skip the guard and silently fall through to the
  // auto-enable arm below (.claude/rules/providers.md, "cover the CREATE
  // path"). `create()` has no wrapping catch around this point, so the
  // helper's plain Error is converted here rather than escaping untyped
  // into the deploy engine's retry loop -- same treatment as the GSI
  // translation below.
  const streamSpecInput = properties['StreamSpecification'] as Record<string, unknown> | undefined;
  let stream: { viewType: string; substituted: boolean } | undefined;
  if (streamSpecInput != null) {
    let streamViewType: string;
    // issue #1653 (create-path sibling): a SUBSTITUTED value is the same
    // class as a dropped key (.claude/rules/providers.md, #1633) — under the
    // replay downgrade the deploy SUCCEEDS while the engine records the
    // MALFORMED desired block, so `readCurrentState` can never match it and
    // the difference is permanent phantom drift.
    //
    // This arm is NOT the "replay-CREATE -> DROP the key" case the #1612
    // carve-out describes: that answer is scoped to a SKIP, where nothing
    // reached AWS. Here the downgrade SUBSTITUTES the default and the block
    // IS applied — a stream really is created — so the rule that binds is
    // "what you return is what you SENT", and dropping the key would record
    // that cdkd sent nothing. The recorded shape is the CFn one
    // (`StreamViewType` only — `AWS::DynamoDB::GlobalTable`'s
    // `StreamSpecification` declares no `StreamEnabled`, verified against
    // aws-cdk-lib's `convertCfnGlobalTableStreamSpecificationPropertyToCloudFormation`),
    // so the effective bag is indistinguishable from what an ordinary
    // template-path create of the same table records.
    //
    // LIVE. `streamSpecSubstituted` can only be set when
    // `context.replayingState` is true, and the sole caller that sets that
    // flag is `rollback-executor/replay-reverse-replacement.ts`'s reverse-replacement arm — which
    // HONOURS `effectiveProperties` as of issue #1682 (PR #1696): the bag
    // handed to `create()` IS `previousState.properties`, so what this arm
    // returns replaces the record's `properties` wholesale. Before that the
    // arm rebuilt the record from `prev.properties` and every provider's
    // replay-CREATE substitution was announced into a void.
    //
    // Live-tested by `tests/integration/rollback-replay-effective-props`
    // (`StreamTable`, issue #1706): it pins the recorded CFn shape
    // `{ StreamViewType }` and a clean diff against the live table.
    let streamSpecSubstituted = false;
    try {
      // `replayWarn` (issue #1544): a state record written by an older
      // binary can carry `StreamSpecification: ''`, and on the rollback
      // executor's reverse-replacement replay the user cannot edit that
      // record — a hard refusal would leave the old table unrestorable. The
      // downgrade treats the malformed block as `{}` (stream enabled with
      // the NEW_AND_OLD_IMAGES default, exactly what an empty block means),
      // warns, and proceeds; template-path creates keep the refusal.
      // The wrapper preserves `replayWarn`'s gate exactly: with no replay
      // downgrade in effect the options bag stays EMPTY, so a template-path
      // create keeps the hard refusal rather than silently gaining one.
      //
      // "Do not infer the skip by wrapping `onUnusable`" (#1612) does not
      // bind here: that rule guards a callback SHARED by SKIP-class guards
      // and warn-and-DEFAULT reads, where a generic wrapper cannot tell the
      // two apart and would record a defaulted-but-APPLIED value as skipped.
      // This is one call site of known class — a `readConfigString`
      // warn-and-DEFAULT — and what it records is precisely the DEFAULT that
      // was applied, which is the outcome that rule wants.
      const replayDowngrade = replayWarn(log, context).onUnusable;
      streamViewType = readConfigString(
        streamSpecInput,
        'StreamViewType',
        'NEW_AND_OLD_IMAGES',
        'AWS::DynamoDB::GlobalTable StreamSpecification',
        replayDowngrade
          ? {
              onUnusable: (message) => {
                streamSpecSubstituted = true;
                replayDowngrade(message);
              },
            }
          : {}
      );
    } catch (error) {
      // A cdkd-authored refusal: masked, never stamped (`wrapMaskedAwsError`
      // is for relayed AWS text only).
      throw new ProvisioningError(
        log.mask(describeAwsFailure(error).detail),
        resourceType,
        logicalId,
        undefined,
        error instanceof Error ? error : undefined
      );
    }
    stream = { viewType: streamViewType, substituted: streamSpecSubstituted };
  }

  // The `GlobalSecondaryIndexes` shape guard (issue #1544's replay downgrade
  // stays `create()`'s: on a replay it warns there and creates no indexes).
  // Converted to a ProvisioningError as `create()`'s GSI translation catch
  // converts it.
  if (!replayWarn(log, context).onUnusable) {
    try {
      unusableGlobalSecondaryIndexes(properties, undefined, log.mask);
    } catch (error) {
      // A cdkd-authored refusal: masked, never stamped (`wrapMaskedAwsError` is
      // for relayed AWS text only).
      throw new ProvisioningError(
        log.mask(describeAwsFailure(error).detail),
        resourceType,
        logicalId,
        undefined,
        error instanceof Error ? error : undefined
      );
    }
  }

  // An `SSEEnabled` that is not a boolean is refused rather than read: the
  // fallback in `create()` would ENABLE encryption for it. A replay of a state
  // record (which the user cannot edit) warns and takes that fallback.
  const sseEnabledRefusal = configBooleanRefusal(
    properties['SSESpecification'],
    'SSEEnabled',
    'AWS::DynamoDB::GlobalTable SSESpecification'
  );
  if (sseEnabledRefusal !== undefined) {
    const onReplay = replayWarn(log, context).onUnusable;
    if (!onReplay) {
      throw new ProvisioningError(
        log.mask(
          `AWS::DynamoDB::GlobalTable ${logicalId}: ${sseEnabledRefusal}. Nothing was created; ` +
            `fix the template value`
        ),
        resourceType,
        logicalId
      );
    }
    onReplay(`${sseEnabledRefusal}. Encryption is enabled, the block's default.`);
  }
  // cfn-verdict: ddb-gt-ttl-enable-without-name (dated in scripts/cfn-verdicts.ts, #8006)
  // go-to-k/cdkd#7743: `Enabled: true` with no `AttributeName` created the
  // table without TTL and reported success, where CloudFormation fails the
  // create. A replay of a state record warns: nothing is sendable for it.
  const ttlRefusal = ttlEnableWithoutNameRefusal(
    properties['TimeToLiveSpecification'],
    'AWS::DynamoDB::GlobalTable TimeToLiveSpecification'
  );
  if (ttlRefusal !== undefined) {
    const onReplay = replayWarn(log, context).onUnusable;
    if (!onReplay) {
      throw new ProvisioningError(
        log.mask(
          `AWS::DynamoDB::GlobalTable ${logicalId}: ${ttlRefusal}. Nothing was created; ` +
            `fix the template value`
        ),
        resourceType,
        logicalId
      );
    }
    onReplay(`${ttlRefusal}. The table is created without TimeToLive.`);
  }
  // go-to-k/cdkd#5365: the per-replica settings the wiring sends, read by the
  // write plan's own readers, refused before anything is created; the
  // region-free half (`replicaSettingsShapeRefusal`). A replay of a state
  // record (which the user cannot edit) skips an unreadable block instead.
  const replicaShapeRefusal = replicaSettingsShapeRefusal(properties, undefined);
  if (replicaShapeRefusal !== undefined && !replayWarn(log, context).onUnusable) {
    throw wrapReplicaSettingsError(log.mask, logicalId, resourceType, replicaShapeRefusal);
  }
  return {
    desiredReplicaTags,
    tableName,
    keySchema,
    attributeDefinitions,
    billingMode,
    billingModeSubstituted,
    billingModeAbsentOnReplay,
    stream,
  };
}
