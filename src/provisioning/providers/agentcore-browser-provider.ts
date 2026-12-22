import {
  BedrockAgentCoreControlClient,
  GetBrowserCommand,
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

export const DEFAULT_BROWSER_ID = 'aws.browser.v1';

export class AgentCoreBrowserProvider implements ResourceProvider {
  private client: BedrockAgentCoreControlClient;
  private logger = getLogger().child('AgentCoreBrowserProvider');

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
    ['AWS::BedrockAgentCore::Browser', new Set<string>([])],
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
    this.logger.debug(`Adopting AWS-managed default browser for ${logicalId}`);

    try {
      const response = await this.client.send(
        new GetBrowserCommand({ browserId: DEFAULT_BROWSER_ID })
      );

      const browserArn = response.browserArn!;
      this.logger.debug(`Adopted default browser ${DEFAULT_BROWSER_ID} (${browserArn})`);

      return {
        physicalId: browserArn,
        attributes: definedAttributes({
          BrowserArn: browserArn,
          BrowserId: response.browserId ?? DEFAULT_BROWSER_ID,
          Name: response.name,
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
            `Failed to adopt the AWS-managed default browser for ${logicalId}: ${text}${text.endsWith('.') ? '' : '.'} ` +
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
    this.logger.debug(`No-op update for default browser ${logicalId}`);
    return { physicalId, wasReplaced: false };
  }

  async delete(logicalId: string, _physicalId: string, _resourceType: string): Promise<void> {
    this.logger.debug(`No-op delete for AWS-managed default browser ${logicalId}`);
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'BrowserArn') {
      return physicalId;
    }
    if (attributeName === 'BrowserId') {
      return DEFAULT_BROWSER_ID;
    }
    if (attributeName === 'Name' || attributeName === 'Status') {
      const response = await this.client.send(
        new GetBrowserCommand({ browserId: DEFAULT_BROWSER_ID })
      );
      return attributeName === 'Name' ? response.name : response.status;
    }

    throw new Error(`Unsupported attribute: ${attributeName} for AWS::BedrockAgentCore::Browser`);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return [];
  }

  async readCurrentState(): Promise<Record<string, unknown>> {
    return {};
  }

  async import(_input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const response = await this.client.send(
      new GetBrowserCommand({ browserId: DEFAULT_BROWSER_ID })
    );
    return {
      physicalId: response.browserArn!,
      attributes: definedAttributes({
        BrowserArn: response.browserArn!,
        BrowserId: response.browserId ?? DEFAULT_BROWSER_ID,
        Name: response.name,
        Status: response.status,
      }),
    };
  }
}
