import {
  LambdaClient,
  AddPermissionCommand,
  GetPolicyCommand,
  RemovePermissionCommand,
  ResourceNotFoundException,
  type FunctionUrlAuthType,
} from '@aws-sdk/client-lambda';
import { getLogger } from '../../utils/logger.js';
import { lambdaFunctionNameForMask } from '../../utils/lambda-function-name.js';
import { isDriftRevert, revertReplacementRefusal } from '../revert-no-replace.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { LambdaCreateClientCache } from './lambda-create-client.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  lambdaPermissionMatchesDeclared,
  OWN_WRITE_REREAD_DELAYS_MS,
  reReadUntilSettled,
} from '../settle-after-own-write.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { isRedactedRecordedValue, redactedDeleteAddressSkip } from '../redacted-delete-address.js';
import { stateOrphanRecordRemedy } from '../state-orphan-remedy.js';
import {
  generateResourceName,
  getCurrentStackInstanceId,
  isBeforeStateRead,
} from '../resource-name.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';

/**
 * The short `ResourceDeleteResult.reason` the missing-`FunctionName` DELETE arm
 * reports (issue [#1770](https://github.com/go-to-k/cdkd/issues/1770)).
 *
 * Rendered inline on the destroy status line, so it is the SHORT form; the full
 * remediation sentence goes out as the `logger.warn` beside it.
 */
export const PERMISSION_FUNCTION_NAME_SKIP_REASON =
  'FunctionName missing from state — no delete issued';

/**
 * The short `ResourceDeleteResult.reason` for a composite physicalId whose
 * trailing StatementId segment is empty (`"<functionArn>|"`).
 *
 * Its own reason rather than {@link PERMISSION_FUNCTION_NAME_SKIP_REASON}: the
 * function may be perfectly well named, and pointing the user at FunctionName
 * would send them to the wrong half of the record.
 */
export const PERMISSION_STATEMENT_ID_SKIP_REASON =
  'empty StatementId in state physicalId — no delete issued';

/**
 * The deploy-side caveat the skip warning in this file carries (issue
 * [#1762](https://github.com/go-to-k/cdkd/issues/1762)).
 *
 * "Repair state.json and re-run" is only true on DESTROY, where the skip KEEPS
 * the record. The same arm is ALSO reached from `deploy-engine.ts` and
 * `rollback-executor.ts`, which discard the delete result and DROP the record —
 * there the id is gone, so re-running cannot help and the resource has to be
 * removed by hand. Mirrors the caveat `compositeIdFormatMessage` already
 * carries for the composite-id family; a remedy that is impossible on the path
 * the user is actually on is worse than no remedy.
 */
const DEPLOY_SKIP_CAVEAT =
  `NOTE this arm is ALSO reached from cdkd deploy. Since issue 1762 the DELETE of a resource ` +
  `removed from the template behaves like destroy — the record is KEPT and the next deploy ` +
  `re-attempts it — but a REPLACEMENT / rollback delete FAILS the resource instead ` +
  `(https://github.com/go-to-k/cdkd/issues/1762), leaving the old one untracked; there, remove the resource by hand.`;

/** `value` when it is a string, else `undefined` (a derived-name pair's name side). */
function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** `[value, value]` and `[value, its bare function name]`, for a string `value`. */
function functionNamePairs(value: unknown): Array<readonly [unknown, string | undefined]> {
  return typeof value === 'string'
    ? [
        [value, value],
        [value, lambdaFunctionNameForMask(value)],
      ]
    : [];
}

/**
 * AWS Lambda Permission Provider
 *
 * Implements resource provisioning for AWS::Lambda::Permission using the Lambda SDK.
 * WHY: AddPermission is synchronous - the CC API adds unnecessary polling overhead
 * (1s->2s->4s->8s) for an operation that completes immediately.
 */
export class LambdaPermissionProvider implements ResourceProvider {
  private lambdaClient: LambdaClient;
  /** `AddPermission` goes through this client, which refuses the SDK retry of a 5xx (issue #4639). */
  private readonly createClient = new LambdaCreateClientCache(() => this.lambdaClient);
  private logger = getLogger().child('LambdaPermissionProvider');
  /** Re-read schedule of the post-write baseline capture; tests set it to zeros. */
  protected ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::Permission',
      new Set([
        'FunctionName',
        'Action',
        'Principal',
        'SourceArn',
        'SourceAccount',
        'PrincipalOrgID',
        'EventSourceToken',
        'FunctionUrlAuthType',
        'InvokedViaFunctionUrl',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.lambdaClient = awsClients.lambda;
  }

  /**
   * The masked sinks ONE `create()` / `update()` logs and refuses through
   * (issue #2177, `.claude/rules/provider-masking.md`): `createMaskedLogSinks`
   * over the context's masker, extended by `withDerivedNameMasks` with `pairs`
   * -- each `[template value, name derived from it]`. A permission addresses
   * its function by the `FunctionName` the template may have resolved from a
   * secret, and a Cloud Control-shaped physical id embeds it. Built per call;
   * never cached on the provider, which serves concurrent resources.
   */
  private operationSinks(
    maskSecrets: MaskerFn | undefined,
    pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
  ): MaskedLogSinks {
    return withDerivedNameMasks(this.logger, createMaskedLogSinks(this.logger, maskSecrets), pairs);
  }

  /**
   * The failure wrap this provider's create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDeniedException` names the
   * caller's assumed-role ARN. AWS's own text goes to `debug` through the
   * operation's masker, and the wrap is stamped `markRedactedCause`, so the
   * retry classifiers read the withheld text on the `cause` chain. An "already
   * exists" (a taken statement id) is restated ({@link relayedNameCollision}).
   * A cdkd-authored or transport error keeps its text, masked (issue #2177),
   * stamped only when the mask changed it (`wrapMaskedAwsError`, issue #4244);
   * a non-`Error` throw is withheld like an AWS one, unstamped (it has no
   * chain). The delete tests its typed not-found before it wraps. A method, so
   * `gen-update-wrap-coverage` sees the catch that throws it as a wrap.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call.
   */
  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Every check `create()` makes on the bag before its first AWS call. */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { functionName: string; action: string; principal: string } {
    const functionName = properties['FunctionName'] as string;
    if (!functionName) {
      throw new ProvisioningError(
        `FunctionName is required for Lambda permission ${logicalId}`,
        resourceType,
        logicalId
      );
    }

    const action = properties['Action'] as string;
    if (!action) {
      throw new ProvisioningError(
        `Action is required for Lambda permission ${logicalId}`,
        resourceType,
        logicalId
      );
    }

    const principal = properties['Principal'] as string;
    if (!principal) {
      throw new ProvisioningError(
        `Principal is required for Lambda permission ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return { functionName, action, principal };
  }

  /**
   * Create a Lambda permission.
   *
   * `context` is read for its masker only (issue #2177).
   */
  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    // Issue #2177: every create() line and failure goes through this one sink
    // set.
    const desiredFunction = stringOrUndefined(properties['FunctionName']);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], desiredFunction],
      // The bare name too: AWS may quote the function by name, not by ARN.
      [
        properties['FunctionName'],
        desiredFunction === undefined ? undefined : lambdaFunctionNameForMask(desiredFunction),
      ],
    ]);
    log.debug(`Creating Lambda permission ${logicalId}`);

    const { functionName, action, principal } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );
    const statementId = permissionStatementId(logicalId);

    try {
      const addParams: import('@aws-sdk/client-lambda').AddPermissionCommandInput = {
        FunctionName: functionName,
        StatementId: statementId,
        Action: action,
        Principal: principal,
      };
      if (properties['SourceArn']) addParams.SourceArn = properties['SourceArn'] as string;
      if (properties['SourceAccount'])
        addParams.SourceAccount = properties['SourceAccount'] as string;
      if (properties['PrincipalOrgID'])
        addParams.PrincipalOrgID = properties['PrincipalOrgID'] as string;
      if (properties['EventSourceToken'])
        addParams.EventSourceToken = properties['EventSourceToken'] as string;
      if (properties['FunctionUrlAuthType'])
        addParams.FunctionUrlAuthType = properties['FunctionUrlAuthType'] as FunctionUrlAuthType;
      if (properties['InvokedViaFunctionUrl'] !== undefined)
        addParams.InvokedViaFunctionUrl = properties['InvokedViaFunctionUrl'] as boolean;

      const createClient = await this.createClient.get();
      await createClient.send(new AddPermissionCommand(addParams));

      log.debug(`Successfully created Lambda permission ${logicalId}: ${statementId}`);

      return {
        physicalId: statementId,
        attributes: {
          Id: statementId,
        },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Lambda permission ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            statementId,
            cause
          )
      );
    }
  }

  /**
   * Update a Lambda permission
   *
   * Lambda permissions cannot be updated in-place. Remove old and add new.
   *
   * `context` is read for its masker only (issue #2177), and forwarded to the
   * re-adding `create()` as that masker alone, never `replayingState`.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    // Issue #2177: every update() line and failure goes through this one sink
    // set. A Cloud Control-shaped physical id (`<function>|<statementId>`)
    // embeds the function the record addresses; either side's `FunctionName`
    // being secret-derived makes that segment a needle (the previous side
    // covers a rotated secret whose old plaintext is in no bag of this deploy).
    const recordedFunction = physicalId.includes('|')
      ? physicalId.slice(0, physicalId.lastIndexOf('|')) || undefined
      : undefined;
    const recordedFunctionName =
      recordedFunction === undefined ? undefined : lambdaFunctionNameForMask(recordedFunction);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], recordedFunction],
      [previousProperties['FunctionName'], recordedFunction],
      // The bare name too: AWS may quote the function by name, not by ARN.
      [properties['FunctionName'], recordedFunctionName],
      [previousProperties['FunctionName'], recordedFunctionName],
      // The remove targets the previous `FunctionName` (the desired one when
      // none was recorded) whatever the physical id's shape: an SDK-written id
      // is the bare statement id and names no function. Each as written and
      // by its bare name.
      ...functionNamePairs(previousProperties['FunctionName']),
      ...functionNamePairs(properties['FunctionName']),
    ]);
    log.debug(`Updating Lambda permission ${logicalId}: ${physicalId}`);

    // go-to-k/cdkd#6638: a permission has no update API, so this remove + add
    // re-creates the statement: it is absent from the function's policy
    // between the calls (an invoke is refused), and a Cloud Control-shaped id
    // (`<function>|<statementId>`) becomes the bare statement id. Every
    // property is create-only, so a deploy replaces through the engine and
    // never routes a template change here; a revert never re-creates it.
    if (isDriftRevert(context)) {
      throw revertReplacementRefusal(
        resourceType,
        logicalId,
        'a Lambda permission has no update API and is changed only by removing and re-adding its statement'
      );
    }

    try {
      // Remove old permission
      const oldFunctionName =
        (previousProperties['FunctionName'] as string) || (properties['FunctionName'] as string);

      // physicalId may be in "functionArn|statementId" format (from CC API)
      const oldStatementId = physicalId.includes('|') ? physicalId.split('|').pop()! : physicalId;

      try {
        await this.lambdaClient.send(
          new RemovePermissionCommand({
            FunctionName: oldFunctionName,
            StatementId: oldStatementId,
          })
        );
      } catch (error) {
        if (!(error instanceof ResourceNotFoundException)) {
          throw error;
        }
        log.debug(`Old permission ${oldStatementId} not found, continuing with add`);
      }

      // Add new permission. The masker only (extended by this operation's
      // needles), never `replayingState`.
      const createResult = await this.create(logicalId, resourceType, properties, {
        maskSecrets: log.mask,
      });

      return {
        physicalId: createResult.physicalId,
        wasReplaced: false,
        attributes: createResult.attributes ?? {},
      };
    } catch (error) {
      if (error instanceof ProvisioningError) {
        throw error;
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update Lambda permission ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /**
   * Delete a Lambda permission
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    this.logger.debug(`Deleting Lambda permission ${logicalId}: ${physicalId}`);

    // physicalId is either the bare statementId or the composite
    // "<functionName-or-arn>|<statementId>" shape (CC-API records, and pre-v7
    // records routed to this SDK provider). AWS's StatementId pattern is
    // `[a-zA-Z0-9-_.]+`, which FORBIDS "|", so a "|" anywhere in the physicalId
    // can only ever be the composite separator — never part of the id itself.
    const physicalIdSegments = physicalId.split('|');
    const isComposite = physicalIdSegments.length > 1;
    const statementId = isComposite
      ? physicalIdSegments[physicalIdSegments.length - 1]!
      : physicalId;

    // Issue #1770: RemovePermission is addressed by FunctionName + StatementId.
    // Only when NEITHER source names a function is there a call cdkd cannot
    // make — and skipping is expensive now (it preserves the state record and
    // exits non-zero), so exhaust both sources before reporting one.
    //
    // Source 1: the state record. The `typeof` check is load-bearing — a truthy
    // NON-string (an unresolved `{ Ref: ... }`, or an array) would otherwise
    // reach the SDK, which URI-encodes it into a garbage label: `[object
    // Object]` comes back ResourceNotFoundException and the idempotent arm
    // below then reports the statement DELETED, while `['my-fn']` coerces to a
    // bare name nothing validated and can succeed against the WRONG function.
    // Mirrors the same guard in iam-policy/delete.ts.
    // go-to-k/cdkd#3952: a redacted FunctionName names no function, so it is
    // treated as absent here and the physicalId below gets its turn.
    const recordedFunctionName = properties?.['FunctionName'];
    const functionNameRedacted = isRedactedRecordedValue(recordedFunctionName);
    const functionNameFromProperties =
      typeof recordedFunctionName === 'string' && !functionNameRedacted
        ? recordedFunctionName
        : undefined;

    // Source 2: the composite physicalId's leading segment. Since "|" can only
    // be the separator (above), that segment IS the FunctionName half of the
    // CFn primary identifier `[FunctionName, Id]` — which
    // `src/cli/commands/export.ts` documents as often a BARE name, not only an
    // ARN. Lambda's `FunctionName` parameter accepts either, so both are taken;
    // refusing the bare form would decline a genuine second source and put this
    // arm back in the class issue #1770 exists to remove.
    //
    // An ARN is additionally REGION-CHECKED. This provider holds ONE client, at
    // the stack's region, so a cross-region ARN would send RemovePermission to
    // the wrong region, come back ResourceNotFoundException, and be reported
    // DELETED by the idempotent arm while the real statement stayed live. cdkd
    // has no client that could reach it, so "could not address it" — a skip —
    // is the honest answer. A bare name carries no region and is resolved
    // against this client, which is exactly right.
    let functionNameFromPhysicalId: string | undefined;
    const leadingSegment = isComposite ? physicalIdSegments[0]! : '';
    if (leadingSegment !== '') {
      if (!leadingSegment.startsWith('arn:')) {
        functionNameFromPhysicalId = leadingSegment;
      } else if (leadingSegment.includes(':function:')) {
        const arnRegion = leadingSegment.split(':')[3];
        const clientRegion = await this.lambdaClient.config.region();
        if (arnRegion === clientRegion) {
          functionNameFromPhysicalId = leadingSegment;
        } else {
          this.logger.debug(
            `Lambda permission ${logicalId}: physicalId ARN region ${arnRegion} does not match ` +
              `the client region ${clientRegion}, so it cannot be used as a FunctionName`
          );
        }
      }
    }

    // A composite physicalId with an EMPTY trailing segment ("<arn>|") names no
    // statement, and RemovePermission would reject the empty HTTP label with a
    // hard error rather than the honest skip this is. Checked before the
    // FunctionName guard because it holds however the function was resolved.
    if (statementId === '') {
      this.logger.warn(
        safeMsg`Lambda permission ${logicalId} has no StatementId in its physicalId ` +
          safeMsg`("${physicalId}"), skipping deletion — no AWS call is issued, so the permission ` +
          `statement is LEFT IN PLACE on the function's resource policy, UNLESS the function ` +
          `itself is part of this stack (deleting it removes its whole resource policy, and ` +
          `then only the cdkd record is stale — clear it with ` +
          // go-to-k/cdkd#4602: the whole-stack form only on a stack destroy.
          safeMsg`${stateOrphanRecordRemedy(context, logicalId)}). ` +
          `Otherwise repair the physicalId in state.json and re-run, or remove the statement ` +
          `by hand ('aws lambda remove-permission'). ${DEPLOY_SKIP_CAVEAT}`
      );
      return { outcome: 'skipped', reason: PERMISSION_STATEMENT_ID_SKIP_REASON };
    }

    const functionName = functionNameFromProperties || functionNameFromPhysicalId;
    if (!functionName && functionNameRedacted) {
      const skip = redactedDeleteAddressSkip(
        this.logger,
        logicalId,
        'Lambda permission',
        ['FunctionName'],
        context
      );
      if (skip) return skip;
    }
    if (!functionName) {
      this.logger.warn(
        safeMsg`FunctionName not available for Lambda permission ${logicalId} (neither the state ` +
          `record's FunctionName nor a function ARN in the physicalId), skipping deletion — no ` +
          `AWS call is issued, so the permission statement is LEFT IN PLACE on the function's ` +
          `resource policy, UNLESS the function itself is part of this stack (deleting it ` +
          `removes its whole resource policy, and then only the cdkd record is stale — clear ` +
          safeMsg`it with ${stateOrphanRecordRemedy(context, logicalId)}). ` +
          `Otherwise repair the record's FunctionName in ` +
          `state.json and re-run, or remove the statement by hand ` +
          `('aws lambda remove-permission'). ${DEPLOY_SKIP_CAVEAT}`
      );
      return { outcome: 'skipped', reason: PERMISSION_FUNCTION_NAME_SKIP_REASON };
    }

    try {
      await this.lambdaClient.send(
        new RemovePermissionCommand({
          FunctionName: functionName,
          StatementId: statementId,
        })
      );
      this.logger.debug(`Successfully deleted Lambda permission ${logicalId}`);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.lambdaClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Lambda permission ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Lambda permission ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this statement is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(): string[] {
    return [
      'Action',
      'EventSourceToken',
      'FunctionUrlAuthType',
      'InvokedViaFunctionUrl',
      'Principal',
      'PrincipalOrgID',
      'SourceAccount',
      'SourceArn',
    ];
  }

  /**
   * Read the AWS-current Lambda permission in CFn-property shape.
   *
   * `AWS::Lambda::Permission` has no per-statement Get API — `GetPolicy` on
   * the parent function returns the entire resource-based policy as a JSON
   * string, and we have to scan its `Statement` array for the one with our
   * `Sid` (cdkd's physicalId).
   *
   * Returns `undefined` when `properties.FunctionName` is missing (the
   * sub-resource needs the parent) or the policy document does not parse.
   *
   * Returns `RESOURCE_NOT_FOUND` when the function or its policy is gone
   * (`ResourceNotFoundException`), the policy is empty, or the matching
   * `Sid` isn't present.
   *
   * The reverse-mapping from policy statement back to CFn shape:
   *   - `Action` → `Sid`'s `Action` (string or first element if array).
   *   - `Principal` → `Service` / `AWS` / `*` (CFn flat string form).
   *   - `Condition.ArnLike.AWS:SourceArn` → `SourceArn`.
   *   - `Condition.StringEquals.AWS:SourceAccount` → `SourceAccount`.
   *   - `Condition.StringEquals.aws:PrincipalOrgID` → `PrincipalOrgID`.
   *   - `Condition.StringEquals.lambda:EventSourceToken` → `EventSourceToken`.
   *   - `Condition.StringEquals.lambda:FunctionUrlAuthType` →
   *     `FunctionUrlAuthType`.
   *   - `Condition.Bool.lambda:InvokedViaFunctionUrl == "true"` →
   *     `InvokedViaFunctionUrl: true` (AWS encodes the CFn boolean by
   *     injecting a `Bool` condition keyed on the `lambda:InvokedViaFunctionUrl`
   *     IAM context key; the value comes back as the IAM-canonical string
   *     `"true"`, not a JSON boolean — verified empirically against the live
   *     us-east-1 endpoint, 2026-05-29). Explicit `false` is a no-op at AWS:
   *     no Condition is injected and readback omits the key, which round-trips
   *     to "absent" matching CFn's default.
   *   - `Condition.ArnLike.AWS:SourceAccount` is left alone — drift on the
   *     condition operator key would be confusing here.
   *
   * The baseline capture right after cdkd's own write (`afterOwnWrite`,
   * go-to-k/cdkd#6609): a just-added statement can still read back missing,
   * or as the statement an update replaced. It is re-asked until every key
   * above reads as declared. A statement still missing captures no baseline
   * (drift then compares against the template); another statement is
   * recorded as read (`settle-after-own-write.ts` says why). Every other read
   * takes the first answer.
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    // No function name: the read answers `undefined` however often it is asked.
    if (context?.afterOwnWrite !== true || typeof properties?.['FunctionName'] !== 'string') {
      return this.readPermission(physicalId, properties);
    }
    const { answer, settled } = await reReadUntilSettled(
      () => this.readPermission(physicalId, properties),
      (read) =>
        read !== undefined &&
        read !== RESOURCE_NOT_FOUND &&
        lambdaPermissionMatchesDeclared(read, properties),
      this.ownWriteRereadDelaysMs
    );
    if (settled || (answer !== undefined && answer !== RESOURCE_NOT_FOUND)) return answer;
    this.logger.debug(
      safeMsg`No drift baseline captured for permission ${physicalId}: its function policy still read back no such statement after the write`
    );
    return undefined;
  }

  /** One read of {@link readCurrentState}, the answer taken as AWS gives it. */
  private async readPermission(
    physicalId: string,
    properties: Record<string, unknown> | undefined
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const functionName = properties?.['FunctionName'] as string | undefined;
    if (!functionName) return undefined;

    // physicalId may be in legacy "functionArn|statementId" format
    const statementId = physicalId.includes('|') ? physicalId.split('|').pop()! : physicalId;

    let policyDoc;
    try {
      const resp = await this.lambdaClient.send(
        new GetPolicyCommand({ FunctionName: functionName })
      );
      policyDoc = resp.Policy;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }

    if (!policyDoc) return RESOURCE_NOT_FOUND;

    interface PolicyStatement {
      Sid?: string;
      Action?: string | string[];
      Principal?: string | Record<string, string | string[]>;
      Condition?: Record<string, Record<string, string | string[]>>;
    }
    let parsed: { Statement?: PolicyStatement[] };
    try {
      parsed = JSON.parse(policyDoc) as { Statement?: PolicyStatement[] };
    } catch {
      return undefined;
    }

    const statement = parsed.Statement?.find((s) => s.Sid === statementId);
    // go-to-k/cdkd#4283: the statement is gone from a readable policy.
    if (!statement) return RESOURCE_NOT_FOUND;

    const result: Record<string, unknown> = { FunctionName: functionName };

    if (statement.Action !== undefined) {
      result['Action'] = Array.isArray(statement.Action) ? statement.Action[0] : statement.Action;
    }

    // Principal: CFn shape is a flat string ("lambda.amazonaws.com",
    // "123456789012", "*"). IAM normalizes it as { Service: "lambda.amazonaws.com" }
    // or { AWS: "..." } etc. — flatten for comparability.
    if (statement.Principal !== undefined) {
      const p = statement.Principal;
      if (typeof p === 'string') {
        result['Principal'] = p;
      } else if (typeof p === 'object') {
        const value = p['Service'] ?? p['AWS'] ?? p['Federated'] ?? undefined;
        if (value !== undefined) {
          result['Principal'] = Array.isArray(value) ? value[0] : value;
        }
      }
    }

    const condition = statement.Condition;
    if (condition) {
      const sourceArn =
        condition['ArnLike']?.['AWS:SourceArn'] ?? condition['StringEquals']?.['AWS:SourceArn'];
      if (sourceArn !== undefined) {
        result['SourceArn'] = Array.isArray(sourceArn) ? sourceArn[0] : sourceArn;
      }
      const sourceAccount = condition['StringEquals']?.['AWS:SourceAccount'];
      if (sourceAccount !== undefined) {
        result['SourceAccount'] = Array.isArray(sourceAccount) ? sourceAccount[0] : sourceAccount;
      }
      const orgId = condition['StringEquals']?.['aws:PrincipalOrgID'];
      if (orgId !== undefined) {
        result['PrincipalOrgID'] = Array.isArray(orgId) ? orgId[0] : orgId;
      }
      // go-to-k/cdkd#6758: `AddPermission` writes these two as `StringEquals`
      // conditions on the `lambda:` context keys (the AWS Lambda developer
      // guide's function URL and Alexa skill permission examples).
      const token = condition['StringEquals']?.['lambda:EventSourceToken'];
      if (token !== undefined) {
        result['EventSourceToken'] = Array.isArray(token) ? token[0] : token;
      }
      const urlAuthType = condition['StringEquals']?.['lambda:FunctionUrlAuthType'];
      if (urlAuthType !== undefined) {
        result['FunctionUrlAuthType'] = Array.isArray(urlAuthType) ? urlAuthType[0] : urlAuthType;
      }
      // AWS encodes `InvokedViaFunctionUrl: true` by injecting a
      // `Bool` condition keyed on `lambda:InvokedViaFunctionUrl` into the
      // statement (verified empirically against the live us-east-1 endpoint,
      // 2026-05-29). The value comes back as the string "true" / "false".
      const invokedViaUrl = condition['Bool']?.['lambda:InvokedViaFunctionUrl'];
      if (invokedViaUrl === 'true') {
        result['InvokedViaFunctionUrl'] = true;
      }
    }

    return result;
  }

  /**
   * Adopt an existing Lambda permission into cdkd state.
   *
   * **Explicit override only.** A `Lambda::Permission` is a single statement
   * within a function's resource-based policy added via `AddPermission`. It
   * has no independent ARN, no taggable identity, and the only way to find
   * it is to call `GetPolicy` on the parent function and parse the JSON
   * statements — which the user knows by `StatementId` already.
   *
   * Users adopting an existing permission should pass
   * `--resource <logicalId>=<statementId>` (matching the physical id
   * format returned by `create()`).
   */
  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      return { physicalId: input.knownPhysicalId, attributes: { Id: input.knownPhysicalId } };
    }
    return null;
  }
}

/**
 * The StatementId a create sends (go-to-k/cdkd#5137). The template never
 * names one, so cdkd generates it.
 *
 * - A stack with an instance id gets `{StackName}-{LogicalId}-{suffix}`, as
 *   CloudFormation does, with a new suffix at each replacement's name
 *   generation. A replacement then creates its statement under a new id,
 *   whether the function changed or not, and the create runs first.
 * - A legacy stack keeps the bare logical id it has always sent, cut to 100
 *   characters with a hash.
 *
 * AWS allows `[a-zA-Z0-9-_.]`, at most 100 characters; `.` is left out.
 */
export function permissionStatementId(logicalId: string): string {
  // Before the state read the stack's instance id is unknown, so this must not
  // fall back to the legacy id: `generateResourceName` refuses that scope.
  if (getCurrentStackInstanceId() !== undefined || isBeforeStateRead()) {
    return generateResourceName(logicalId, {
      maxLength: 100,
      allowedPattern: /[^a-zA-Z0-9_-]/g,
    });
  }
  let statementId = logicalId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (statementId.length > 100) {
    // Simple hash: sum char codes and convert to hex
    let hashNum = 0;
    for (let i = 0; i < logicalId.length; i++) {
      hashNum = ((hashNum << 5) - hashNum + logicalId.charCodeAt(i)) | 0;
    }
    const hash = Math.abs(hashNum).toString(16).padStart(8, '0').substring(0, 8);
    statementId = `${statementId.substring(0, 91)}-${hash}`;
  }
  return statementId;
}
