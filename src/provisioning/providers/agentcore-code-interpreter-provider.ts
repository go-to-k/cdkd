import {
  BedrockAgentCoreControlClient,
  GetCodeInterpreterCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { definedAttributes } from '../attribute-map.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
} from '../../types/resource.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';

export const DEFAULT_CODE_INTERPRETER_ID = 'aws.codeinterpreter.v1';

export class AgentCoreCodeInterpreterProvider implements ResourceProvider {
  private client: BedrockAgentCoreControlClient;
  private logger = getLogger().child('AgentCoreCodeInterpreterProvider');

  /**
   * Thrown messages are persisted, so AWS text must be withheld; `build` runs twice (must be
   * side-effect-free) and must pass `error` as `cause`.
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

  // Keep the explicit `[]` literal: scripts/gen-property-coverage.ts cannot parse a bare `new
  // Set()`.
  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::BedrockAgentCore::CodeInterpreter', new Set<string>([])],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.client = awsClients.bedrockAgentCoreControl;
  }

  async create(
    logicalId: string,
    resourceType: string,
    _properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Adopting AWS-managed default code interpreter for ${logicalId}`);

    try {
      const response = await this.client.send(
        new GetCodeInterpreterCommand({ codeInterpreterId: DEFAULT_CODE_INTERPRETER_ID })
      );

      const codeInterpreterArn = response.codeInterpreterArn!;
      this.logger.debug(
        `Adopted default code interpreter ${DEFAULT_CODE_INTERPRETER_ID} (${codeInterpreterArn})`
      );

      return {
        physicalId: codeInterpreterArn,
        attributes: definedAttributes({
          CodeInterpreterArn: codeInterpreterArn,
          CodeInterpreterId: response.codeInterpreterId ?? DEFAULT_CODE_INTERPRETER_ID,
          Status: response.status,
        }),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to adopt the AWS-managed default code interpreter for ${logicalId}: ${text}${text.endsWith('.') ? '' : '.'} ` +
              `Bedrock AgentCore may not be available in this region.`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }
  }

  /**
   * Return no `attributes`: an in-place result's map replaces the record, so `{}` would erase what
   * create recorded.
   */
  async update(
    logicalId: string,
    physicalId: string,
    _resourceType: string,
    _properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    _context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`No-op update for default code interpreter ${logicalId}`);
    return { physicalId, wasReplaced: false };
  }

  async delete(logicalId: string, _physicalId: string, _resourceType: string): Promise<void> {
    this.logger.debug(`No-op delete for AWS-managed default code interpreter ${logicalId}`);
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'CodeInterpreterArn') {
      return physicalId;
    }
    if (attributeName === 'CodeInterpreterId') {
      return DEFAULT_CODE_INTERPRETER_ID;
    }
    if (attributeName === 'Status') {
      const response = await this.client.send(
        new GetCodeInterpreterCommand({ codeInterpreterId: DEFAULT_CODE_INTERPRETER_ID })
      );
      return response.status;
    }

    throw new Error(
      `Unsupported attribute: ${attributeName} for AWS::BedrockAgentCore::CodeInterpreter`
    );
  }

  getDriftReadbackKeys(): string[] {
    return [];
  }

  async readCurrentState(): Promise<Record<string, unknown>> {
    return {};
  }

  async import(_input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const response = await this.client.send(
      new GetCodeInterpreterCommand({ codeInterpreterId: DEFAULT_CODE_INTERPRETER_ID })
    );
    return {
      physicalId: response.codeInterpreterArn!,
      attributes: definedAttributes({
        CodeInterpreterArn: response.codeInterpreterArn!,
        CodeInterpreterId: response.codeInterpreterId ?? DEFAULT_CODE_INTERPRETER_ID,
        Status: response.status,
      }),
    };
  }
}
