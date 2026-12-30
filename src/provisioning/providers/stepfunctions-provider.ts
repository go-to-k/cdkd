import { renderedDefinitionSecretPaths } from '../../deployment/secret-redaction/rendered-definition.js';
import {
  SFNClient,
  CreateStateMachineCommand,
  DeleteStateMachineCommand,
  DescribeStateMachineCommand,
  StateMachineDoesNotExist,
  type CreateStateMachineCommandInput,
  type Tag,
  type StateMachineType,
} from '@aws-sdk/client-sfn';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { isSecretDerivedName, maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { definedAttributes } from '../attribute-map.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { generatedNameFor } from '../resource-name.js';
import { SECRET_MASK } from '../../deployment/secret-redaction.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../tag-list.js';
import { identityTimestamp } from '../../deployment/recorded-identity-attributes.js';
import {
  assertRecordedIdentity,
  recordedIdentityId,
  RecordedIdentityError,
} from '../recorded-identity.js';
import { deniedIdentityReadRefusal } from '../identity-read-denied.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  CreateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import {
  stateMachineRevisionId,
  mapEncryptionConfiguration,
  mapDeclaredLoggingConfiguration,
  mapTracingConfiguration,
} from './stepfunctions/shared.js';
import { update, applyTagDiff } from './stepfunctions/update.js';
import {
  checkRunningExecution,
  readStateMachineStatusForDelete,
  SFN_DELETE_MAX_WAIT_MS,
  SFN_DELETE_POLL_INTERVAL_MS,
  SFN_DELETE_WAIT_CONSEQUENCE,
  type RunningExecutionCheck,
} from './stepfunctions/delete-wait.js';
import { waitForGoneAfterDelete } from '../delete-gone-wait.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  DefinitionYamlError,
  rewrittenSecret,
  yamlDefinitionToJson,
  type ConvertedDefinition,
} from './stepfunctions/yaml-definition.js';
import { readCurrentState, importImpl } from './stepfunctions/read-state.js';

const STATE_MACHINE_READBACK_KEYS = [
  'EncryptionConfiguration',
  'LoggingConfiguration',
  'RoleArn',
  'StateMachineName',
  'StateMachineType',
  'Tags',
  'TracingConfiguration',
] as const;

export class StepFunctionsProvider implements ResourceProvider {
  private sfnClient?: SFNClient;
  private s3Client?: S3Client;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('StepFunctionsProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::StepFunctions::StateMachine',
      new Set([
        'StateMachineName',
        'RoleArn',
        'StateMachineType',
        'LoggingConfiguration',
        'TracingConfiguration',
        'Tags',
        'DefinitionString',
        'Definition',
        'DefinitionS3Location',
        'DefinitionSubstitutions',
        'EncryptionConfiguration',
      ]),
    ],
  ]);

  getClient(): SFNClient {
    if (!this.sfnClient) {
      this.sfnClient = new SFNClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.sfnClient;
  }

  private getS3Client(): S3Client {
    if (!this.s3Client) {
      this.s3Client = new S3Client({
        ...ambientClientDefaults(),
        ...s3ClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.s3Client;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Must make no AWS call: a replacement runs it before deleting the old state machine. */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { desiredTags: CfnTagEntry[]; roleArn: string } {
    const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    const roleArn = properties['RoleArn'] as string | undefined;

    if (!roleArn) {
      throw new ProvisioningError(
        `RoleArn is required for Step Functions state machine ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return { desiredTags, roleArn };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating Step Functions state machine ${logicalId}`);
    const { desiredTags, roleArn } = this.createPreflight(
      logicalId,
      resourceType,
      properties,
      context
    );

    const stateMachineName =
      (properties['StateMachineName'] as string | undefined) ||
      (this.generatedCreateName(resourceType, logicalId, properties) as string);

    try {
      const definitionString = await this.buildDefinitionString(
        properties,
        maskerOrIdentity(context?.maskSecrets)
      );

      const tags: Tag[] | undefined =
        properties['Tags'] !== undefined && properties['Tags'] !== null
          ? desiredTags.map((tag) => ({ key: tag.Key, value: tag.Value }))
          : undefined;

      const encryptionConfiguration = mapEncryptionConfiguration(
        properties['EncryptionConfiguration']
      );
      const loggingConfiguration = mapDeclaredLoggingConfiguration(
        properties['LoggingConfiguration']
      );
      const tracingConfiguration = mapTracingConfiguration(properties['TracingConfiguration']);

      const createParams: CreateStateMachineCommandInput = {
        name: stateMachineName,
        definition: definitionString,
        roleArn: roleArn,
        type: properties['StateMachineType'] as StateMachineType | undefined,
        loggingConfiguration,
        tracingConfiguration,
        tags: tags,
        encryptionConfiguration,
      };

      const response = await this.getClient().send(new CreateStateMachineCommand(createParams));

      const stateMachineArn = response.stateMachineArn;
      if (!stateMachineArn) {
        throw new Error('CreateStateMachine did not return stateMachineArn');
      }

      this.logger.debug(
        `Successfully created Step Functions state machine ${logicalId}: ${stateMachineArn}`
      );

      const name = stateMachineArn.split(':').pop() || stateMachineName;

      // CreateStateMachine returns no `revisionId`; the resource exists by now, so a failed
      // read-back must not fail the create.
      let revisionId: string | undefined;
      // Record `creationDate` only from DescribeStateMachine, the same call delete compares with.
      let creationDate: Date | undefined;
      try {
        const described = await this.getClient().send(
          new DescribeStateMachineCommand({ stateMachineArn })
        );
        revisionId = stateMachineRevisionId(described);
        creationDate = described.creationDate;
      } catch (describeError) {
        this.logger.debug(
          `Could not read the revision id of ${logicalId} after create: ${describeAwsFailure(describeError).detail}`
        );
      }

      return {
        physicalId: stateMachineArn,
        attributes: definedAttributes({
          Arn: stateMachineArn,
          Name: name,
          StateMachineRevisionId: revisionId,
          CreationDate: identityTimestamp(creationDate),
        }),
      };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Step Functions state machine ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            stateMachineName,
            cause
          )
      );
    }
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  /**
   * Thrown messages are persisted, so AWS error text (may name role ARNs) stays out. `build` runs
   * twice: keep it side-effect free.
   */
  wrapCaughtError(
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

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting Step Functions state machine ${logicalId}: ${physicalId}`);

    let running: RunningExecutionCheck = 'none';
    try {
      if (recordedIdentityId(resourceType, context) !== undefined) {
        const readCreationDate = async () =>
          identityTimestamp(
            (
              await this.getClient().send(
                new DescribeStateMachineCommand({ stateMachineArn: physicalId })
              )
            ).creationDate
          );
        try {
          await assertRecordedIdentity({
            label: 'Step Functions state machine',
            resourceType,
            logicalId,
            physicalId,
            liveId: await readCreationDate(),
            reread: readCreationDate,
            context,
          });
        } catch (readError) {
          throw (
            deniedIdentityReadRefusal(readError, {
              label: 'Step Functions state machine',
              permission: 'states:DescribeStateMachine',
              resourceType,
              logicalId,
              physicalId,
              context,
            }) ?? readError
          );
        }
      }
      running = await checkRunningExecution(this.getClient(), physicalId, this.logger);
      await this.getClient().send(new DeleteStateMachineCommand({ stateMachineArn: physicalId }));
    } catch (error) {
      if (error instanceof RecordedIdentityError) throw error;
      if (error instanceof StateMachineDoesNotExist) {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          `Step Functions state machine ${physicalId} does not exist, skipping deletion`
        );
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Step Functions state machine ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Delete classifiers read `NotFound` in a message as "already deleted"; only the typed
      // not-found above may mean that.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }

    // A state machine with running executions stays DELETING and needs its role until they end, so
    // wait before returning.
    if (running !== 'none') {
      const why =
        running === 'running'
          ? 'has running executions'
          : 'could not be checked for running executions';
      this.logger.info(
        safeMsg`Step Functions state machine ${logicalId} ${why}; waiting for it to be deleted before deleting what it uses`
      );
      await waitForGoneAfterDelete({
        what: `Step Functions state machine ${physicalId}`,
        resourceType,
        describe: () => readStateMachineStatusForDelete(this.getClient(), physicalId),
        consequence: SFN_DELETE_WAIT_CONSEQUENCE,
        logger: this.logger,
        pollIntervalMs: SFN_DELETE_POLL_INTERVAL_MS,
        maxWaitMs: halfTimeoutWaitCapMs(resourceType, SFN_DELETE_MAX_WAIT_MS),
      });
    }
    this.logger.debug(`Successfully deleted Step Functions state machine ${logicalId}`);
  }

  /**
   * AWS returns only the substituted `Definition`, so template-shaped bags are folded to that
   * shape for drift.
   */
  canonicalizeDriftProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    if (
      properties['DefinitionString'] === undefined &&
      properties['DefinitionSubstitutions'] === undefined
    ) {
      return properties;
    }
    // Never splice a masked value into a longer string (`drift --revert` would write it); mask the
    // whole leaf.
    const substitutions = properties['DefinitionSubstitutions'];
    const maskedNames =
      substitutions !== null && typeof substitutions === 'object' && !Array.isArray(substitutions)
        ? Object.keys(substitutions).filter(
            (name) => (substitutions as Record<string, unknown>)[name] === SECRET_MASK
          )
        : [];
    const body = inlineDefinitionBody(
      properties,
      maskedNames.length === 0
        ? undefined
        : {
            ...(substitutions as Record<string, unknown>),
            ...Object.fromEntries(maskedNames.map((name) => [name, MASKED_SUBSTITUTION_SENTINEL])),
          }
    );
    if (body === undefined) return properties;
    let definition: unknown;
    try {
      definition = JSON.parse(body) as unknown;
    } catch {
      definition = body;
    }
    if (maskedNames.length > 0) definition = maskSentinelLeaves(definition);
    const folded: Record<string, unknown> = { ...properties, Definition: definition };
    delete folded['DefinitionString'];
    delete folded['DefinitionSubstitutions'];
    return folded;
  }

  /**
   * `drift --revert` sends its desired bag through this hook only; unfolded, it writes literal
   * `${name}` over live values.
   */
  async canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return { baseline: this.canonicalizeDriftProperties(resourceType, baseline), aws };
  }

  getDriftSecretPathAliases(
    _resourceType: string,
    properties: Record<string, unknown>,
    secretPaths: ReadonlySet<string>
  ): string[] {
    return renderedDefinitionSecretPaths(properties, secretPaths);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return STATE_MACHINE_READBACK_KEYS;
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType);
  }

  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['StateMachineName']) return undefined;
    return generatedNameFor('AWS::StepFunctions::StateMachine', logicalId);
  }

  async holderCreatedAt(_resourceType: string, physicalId: string): Promise<number | undefined> {
    const resp = await this.getClient().send(
      new DescribeStateMachineCommand({ stateMachineArn: physicalId })
    );
    return resp.creationDate instanceof Date ? resp.creationDate.getTime() : undefined;
  }

  /** A re-created state machine repeats the ARN; only `creationDate` tells the two apart. */
  async resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    if (resourceType !== 'AWS::StepFunctions::StateMachine') return undefined;
    if (!/^arn:[^:]+:states:[^:]+:\d{12}:stateMachine:[^:]+$/.test(physicalId)) return undefined;
    const clientRegion = await this.getClient().config.region();
    if (clientRegion !== context.expectedRegion) return undefined;
    try {
      const resp = await this.getClient().send(
        new DescribeStateMachineCommand({ stateMachineArn: physicalId })
      );
      return identityTimestamp(resp.creationDate);
    } catch (error) {
      if (error instanceof StateMachineDoesNotExist) return RESOURCE_NOT_FOUND;
      throw error;
    }
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  applyTagDiff(
    stateMachineArn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(
      this,
      stateMachineArn,
      resourceType,
      logicalId,
      oldTagsRaw,
      newTagsRaw
    );
  }

  /**
   * DefinitionSubstitutions applies to inline bodies too: CDK and SAM emit `${name}` there as
   * plain text, not in Fn::Sub.
   */
  async buildDefinitionString(
    properties: Record<string, unknown>,
    mask: MaskerFn
  ): Promise<string> {
    const inline = inlineDefinitionBody(properties);
    if (inline !== undefined) return inline;

    const substitutions = properties['DefinitionSubstitutions'];
    const s3Location = properties['DefinitionS3Location'] as
      | { Bucket?: string; Key?: string; Version?: string }
      | undefined;
    if (s3Location?.Bucket && s3Location.Key) {
      const body = await this.fetchDefinitionFromS3(
        s3Location.Bucket,
        s3Location.Key,
        s3Location.Version
      );
      return this.definitionJson(
        body,
        substitutions,
        `s3://${mask(s3Location.Bucket)}/${mask(s3Location.Key)}`,
        mask
      );
    }

    return '{}';
  }

  /** CloudFormation accepts YAML in the S3 object; Step Functions takes JSON only. */
  private definitionJson(
    template: string,
    substitutions: unknown,
    source: string,
    mask: MaskerFn
  ): string {
    const body = applyDefinitionSubstitutions(template, substitutions);
    if (isJsonText(body)) return body;
    let converted: ConvertedDefinition;
    try {
      converted = yamlDefinitionToJson(body);
    } catch (error) {
      throw new Error(
        `DefinitionS3Location object ${source} is neither JSON nor YAML that can be read as a state machine definition (${error instanceof DefinitionYamlError ? error.message : 'unreadable'})`
      );
    }
    const values = (substitutions ?? {}) as Readonly<Record<string, unknown>>;
    const rewritten = rewrittenSecret(
      (filling) => yamlDefinitionToJson(applyDefinitionSubstitutions(template, filling)).json,
      values,
      Object.keys(values).filter(
        (name) => isSecretDerivedName(values[name], mask) && template.includes(`\${${name}}`)
      )
    );
    if (rewritten !== undefined) {
      throw new Error(
        `The secret that DefinitionSubstitutions passes as ${rewritten} changes when DefinitionS3Location object ${source} is read as YAML, so the state machine would hold another value than the secret. Write the placeholder in double quotes in the file: "\${${rewritten}}". If it is quoted already, the value holds a character that YAML quoting changes: read the secret at run time instead.`
      );
    }
    if (converted.aliasLines.length > 0) {
      this.logger.warn(
        safeMsg`DefinitionS3Location object ${source} uses YAML aliases (line ${converted.aliasLines.join(', ')}). CloudFormation does not expand them in a state machine definition, so cdkd sends each one as plain text too. Write the value out instead.`
      );
    }
    if (converted.swallowedLines.length > 0) {
      this.logger.warn(
        safeMsg`DefinitionS3Location object ${source} is not valid JSON and was read as YAML, where a // or /* comment or a missing comma makes the text around it one value (line ${converted.swallowedLines.join(', ')}). CloudFormation sends the same, so members may be missing from the definition. Remove the comment or add the comma.`
      );
    }
    return converted.json;
  }

  private async fetchDefinitionFromS3(
    bucket: string,
    key: string,
    version?: string
  ): Promise<string> {
    this.logger.debug(
      `Fetching state-machine definition from s3://${bucket}/${key}${version ? `?versionId=${version}` : ''}`
    );
    const resp = await this.getS3Client().send(
      new GetObjectCommand({ Bucket: bucket, Key: key, ...(version && { VersionId: version }) })
    );
    if (!resp.Body) {
      throw new Error(`DefinitionS3Location object s3://${bucket}/${key} returned no body`);
    }
    const body = await resp.Body.transformToString();
    if (body.length === 0) {
      throw new Error(`DefinitionS3Location object s3://${bucket}/${key} returned an empty body`);
    }
    return body;
  }
}

function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Single pass: an inserted value is never re-scanned for further tokens. */
export function applyDefinitionSubstitutions(body: string, substitutions: unknown): string {
  if (substitutions === null || typeof substitutions !== 'object' || Array.isArray(substitutions)) {
    return body;
  }
  const map = substitutions as Record<string, unknown>;
  return body.replace(/\$\{([^{}]+)\}/g, (token, name: string) => {
    if (!Object.hasOwn(map, name)) return token;
    const value = map[name];
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return token;
    }
    return String(value);
  });
}

export function inlineDefinitionBody(
  properties: Record<string, unknown>,
  substitutionsOverride?: Record<string, unknown>
): string | undefined {
  const substitutions = substitutionsOverride ?? properties['DefinitionSubstitutions'];
  const definitionString = properties['DefinitionString'];
  const definition = properties['Definition'];
  const value = definitionString !== undefined ? definitionString : definition;
  if (value === undefined) return undefined;
  const body = typeof value === 'string' ? value : JSON.stringify(value);
  return applyDefinitionSubstitutions(body, substitutions);
}

const MASKED_SUBSTITUTION_SENTINEL = '\u{E000}cdkd-masked-substitution\u{E000}';

function maskSentinelLeaves(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.includes(MASKED_SUBSTITUTION_SENTINEL) ? SECRET_MASK : value;
  }
  if (Array.isArray(value)) return value.map((item) => maskSentinelLeaves(item));
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.some(([key]) => key.includes(MASKED_SUBSTITUTION_SENTINEL))) return SECRET_MASK;
    return Object.fromEntries(entries.map(([key, child]) => [key, maskSentinelLeaves(child)]));
  }
  return value;
}
