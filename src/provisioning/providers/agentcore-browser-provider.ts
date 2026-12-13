/**
 * SDK Provider for AWS::BedrockAgentCore::Browser (adopt-only singleton).
 *
 * The CloudFormation registry schema declares this type as a READ-ONLY
 * resource "representing the default service-managed browser"
 * (`aws.browser.v1`): every schema property (`BrowserArn` / `BrowserId` /
 * `Name` / `Status`) is read-only, the only handlers are read/list, and the
 * `BrowserId` pattern is hard-locked to `^aws\.browser\.v1$`. The registry
 * marks it `NON_PROVISIONABLE`, so Cloud Control cannot deploy it and cdkd's
 * pre-flight used to reject it (issue #1038).
 *
 * cdkd therefore provisions it as an ADOPT operation, not a create:
 * - `create` verifies the AWS-managed default browser exists in the deploy
 *   region via `GetBrowser` and records its ARN as the physical id (the
 *   type's primaryIdentifier, matching CFn `Ref` semantics).
 * - `update` is a no-op (no writable properties exist).
 * - `delete` is a no-op — the default browser is AWS-owned and must never
 *   be deleted when a stack is destroyed.
 * - `getAttribute` serves the read-only attributes live from `GetBrowser`.
 *
 * Custom, user-created browsers are a DIFFERENT CFn type
 * (`AWS::BedrockAgentCore::BrowserCustom`, FULLY_MUTABLE) which Cloud
 * Control handles; the `CreateBrowser` / `DeleteBrowser` control-plane ops
 * belong to that type's lifecycle, not this one's.
 */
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

/** The only valid browser id for this type per the CFn schema pattern. */
export const DEFAULT_BROWSER_ID = 'aws.browser.v1';

/**
 * AWS BedrockAgentCore default-Browser Provider (adopt-only).
 */
export class AgentCoreBrowserProvider implements ResourceProvider {
  private client: BedrockAgentCoreControlClient;
  private logger = getLogger().child('AgentCoreBrowserProvider');

  /**
   * The failure wrap this provider's create catch throws.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}), so a create-first
   * replacement still recognises the collision. A cdkd-authored or transport
   * error keeps its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is withheld like
   * an AWS one, unstamped (it has no chain).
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

  // Every CFn schema property on this type is read-only (AWS-managed), so
  // there is nothing to wire into create/update. The explicit empty array
  // literal (not a bare `new Set()`) keeps the declaration parseable by
  // scripts/gen-property-coverage.ts.
  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::BedrockAgentCore::Browser', new Set<string>([])],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.client = awsClients.bedrockAgentCoreControl;
  }

  /**
   * "Create" = adopt the AWS-managed default browser: verify it exists in
   * the deploy region and record its ARN (the CFn primaryIdentifier) as the
   * physical id. Nothing is created in AWS.
   */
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
   * Every property on this type is read-only, so there is nothing to
   * update — keep the existing physical id. No `attributes` either: an
   * in-place result's map REPLACES the record, so `{}` would erase the
   * `BrowserArn` / `BrowserId` / `Name` / `Status` create recorded
   * (go-to-k/cdkd#7009).
   *
   * go-to-k/cdkd#2613: `context` is accepted but no region guard runs. This
   * method sends nothing, so a client in another region than the state record
   * has no call to misdirect; `delete()` is a no-op for the same reason.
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

  /**
   * The default browser is AWS-owned; destroying a stack must never delete
   * it. Pure no-op.
   */
  async delete(logicalId: string, _physicalId: string, _resourceType: string): Promise<void> {
    this.logger.debug(`No-op delete for AWS-managed default browser ${logicalId}`);
  }

  /**
   * Get resource attribute (for Fn::GetAtt resolution). The CFn read-only
   * attribute set is BrowserArn / BrowserId / Name / Status.
   */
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    // readCurrentState reads nothing: no key can be reported.
    return [];
  }

  /** No managed properties → nothing can drift. */
  async readCurrentState(): Promise<Record<string, unknown>> {
    return {};
  }

  /**
   * Import: the type is a singleton pointing at the AWS-managed default
   * browser, so auto-lookup is trivial — resolve it live via `GetBrowser`
   * (no `--resource` override needed; a supplied override is ignored in
   * favor of the live ARN, which is the only valid physical id).
   */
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
