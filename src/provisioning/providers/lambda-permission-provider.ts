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
import { inLambdaPolicyTurn } from '../lambda-policy-turn.js';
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

export const PERMISSION_FUNCTION_NAME_SKIP_REASON =
  'FunctionName missing from state — no delete issued';

export const PERMISSION_STATEMENT_ID_SKIP_REASON =
  'empty StatementId in state physicalId — no delete issued';

const DEPLOY_SKIP_CAVEAT =
  `NOTE this arm is ALSO reached from cdkd deploy. Since issue 1762 the DELETE of a resource ` +
  `removed from the template behaves like destroy — the record is KEPT and the next deploy ` +
  `re-attempts it — but a REPLACEMENT / rollback delete FAILS the resource instead ` +
  `(https://github.com/go-to-k/cdkd/issues/1762), leaving the old one untracked; there, remove the resource by hand.`;

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function functionNamePairs(value: unknown): Array<readonly [unknown, string | undefined]> {
  return typeof value === 'string'
    ? [
        [value, value],
        [value, lambdaFunctionNameForMask(value)],
      ]
    : [];
}

export class LambdaPermissionProvider implements ResourceProvider {
  private lambdaClient: LambdaClient;
  /** `AddPermission` must use this client, which refuses the SDK retry of a 5xx. */
  private readonly createClient = new LambdaCreateClientCache(() => this.lambdaClient);
  private logger = getLogger().child('LambdaPermissionProvider');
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

  private operationSinks(
    maskSecrets: MaskerFn | undefined,
    pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
  ): MaskedLogSinks {
    return withDerivedNameMasks(this.logger, createMaskedLogSinks(this.logger, maskSecrets), pairs);
  }

  /**
   * A method so gen-update-wrap-coverage sees the wrap. `build` runs twice: keep it side-effect
   * free and thread `error` as `cause`.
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

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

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

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const desiredFunction = stringOrUndefined(properties['FunctionName']);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], desiredFunction],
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
      await inLambdaPolicyTurn(
        this.lambdaClient,
        [functionName],
        { logicalId, createOf: resourceType },
        (send) => send(() => createClient.send(new AddPermissionCommand(addParams)))
      );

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

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    const recordedFunction = physicalId.includes('|')
      ? physicalId.slice(0, physicalId.lastIndexOf('|')) || undefined
      : undefined;
    const recordedFunctionName =
      recordedFunction === undefined ? undefined : lambdaFunctionNameForMask(recordedFunction);
    const log = this.operationSinks(context?.maskSecrets, [
      [properties['FunctionName'], recordedFunction],
      [previousProperties['FunctionName'], recordedFunction],
      [properties['FunctionName'], recordedFunctionName],
      [previousProperties['FunctionName'], recordedFunctionName],
      ...functionNamePairs(previousProperties['FunctionName']),
      ...functionNamePairs(properties['FunctionName']),
    ]);
    log.debug(`Updating Lambda permission ${logicalId}: ${physicalId}`);

    // No update API: remove + add leaves a gap where invokes are refused, so a drift revert must
    // not do it.
    if (isDriftRevert(context)) {
      throw revertReplacementRefusal(
        resourceType,
        logicalId,
        'a Lambda permission has no update API and is changed only by removing and re-adding its statement'
      );
    }

    try {
      const oldFunctionName =
        (previousProperties['FunctionName'] as string) || (properties['FunctionName'] as string);

      const oldStatementId = physicalId.includes('|') ? physicalId.split('|').pop()! : physicalId;

      // One turn for both: invokes are refused between the remove and the add.
      const createResult = await inLambdaPolicyTurn(
        this.lambdaClient,
        [oldFunctionName, (properties['FunctionName'] as string) || oldFunctionName],
        { logicalId },
        async (send) => {
          try {
            await send(() =>
              this.lambdaClient.send(
                new RemovePermissionCommand({
                  FunctionName: oldFunctionName,
                  StatementId: oldStatementId,
                })
              )
            );
          } catch (error) {
            if (!(error instanceof ResourceNotFoundException)) {
              throw error;
            }
            log.debug(`Old permission ${oldStatementId} not found, continuing with add`);
          }

          // Pass the masker only, never `replayingState`.
          return this.create(logicalId, resourceType, properties, { maskSecrets: log.mask });
        }
      );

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

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    this.logger.debug(`Deleting Lambda permission ${logicalId}: ${physicalId}`);

    // AWS's StatementId pattern forbids "|", so a "|" is always the composite separator.
    const physicalIdSegments = physicalId.split('|');
    const isComposite = physicalIdSegments.length > 1;
    const statementId = isComposite
      ? physicalIdSegments[physicalIdSegments.length - 1]!
      : physicalId;

    // The `typeof` check matters: a non-string can hit a wrong or garbage function name, and a
    // not-found reads as deleted.
    const recordedFunctionName = properties?.['FunctionName'];
    const functionNameRedacted = isRedactedRecordedValue(recordedFunctionName);
    const functionNameFromProperties =
      typeof recordedFunctionName === 'string' && !functionNameRedacted
        ? recordedFunctionName
        : undefined;

    // A cross-region ARN must be skipped: this region's client would get not-found and report the
    // statement deleted.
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

    if (statementId === '') {
      this.logger.warn(
        safeMsg`Lambda permission ${logicalId} has no StatementId in its physicalId ` +
          safeMsg`("${physicalId}"), skipping deletion — no AWS call is issued, so the permission ` +
          `statement is LEFT IN PLACE on the function's resource policy, UNLESS the function ` +
          `itself is part of this stack (deleting it removes its whole resource policy, and ` +
          `then only the cdkd record is stale — clear it with ` +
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
      await inLambdaPolicyTurn(this.lambdaClient, [functionName], { logicalId }, (send) =>
        send(() =>
          this.lambdaClient.send(
            new RemovePermissionCommand({
              FunctionName: functionName,
              StatementId: statementId,
            })
          )
        )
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
      // Delete classifiers read `NotFoundException` in a message as "already deleted"; only the
      // typed not-found above means gone.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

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

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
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

  private async readPermission(
    physicalId: string,
    properties: Record<string, unknown> | undefined
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const functionName = properties?.['FunctionName'] as string | undefined;
    if (!functionName) return undefined;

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
    if (!statement) return RESOURCE_NOT_FOUND;

    const result: Record<string, unknown> = { FunctionName: functionName };

    if (statement.Action !== undefined) {
      result['Action'] = Array.isArray(statement.Action) ? statement.Action[0] : statement.Action;
    }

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
      const token = condition['StringEquals']?.['lambda:EventSourceToken'];
      if (token !== undefined) {
        result['EventSourceToken'] = Array.isArray(token) ? token[0] : token;
      }
      const urlAuthType = condition['StringEquals']?.['lambda:FunctionUrlAuthType'];
      if (urlAuthType !== undefined) {
        result['FunctionUrlAuthType'] = Array.isArray(urlAuthType) ? urlAuthType[0] : urlAuthType;
      }
      const invokedViaUrl = condition['Bool']?.['lambda:InvokedViaFunctionUrl'];
      if (invokedViaUrl === 'true') {
        result['InvokedViaFunctionUrl'] = true;
      }
    }

    return result;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      return { physicalId: input.knownPhysicalId, attributes: { Id: input.knownPhysicalId } };
    }
    return null;
  }
}

/** Legacy stacks (no instance id) keep the bare logical id as StatementId. */
export function permissionStatementId(logicalId: string): string {
  // Before the state read the instance id is unknown; do not fall back to the legacy id.
  if (getCurrentStackInstanceId() !== undefined || isBeforeStateRead()) {
    return generateResourceName(logicalId, {
      maxLength: 100,
      allowedPattern: /[^a-zA-Z0-9_-]/g,
    });
  }
  let statementId = logicalId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (statementId.length > 100) {
    let hashNum = 0;
    for (let i = 0; i < logicalId.length; i++) {
      hashNum = ((hashNum << 5) - hashNum + logicalId.charCodeAt(i)) | 0;
    }
    const hash = Math.abs(hashNum).toString(16).padStart(8, '0').substring(0, 8);
    statementId = `${statementId.substring(0, 91)}-${hash}`;
  }
  return statementId;
}
