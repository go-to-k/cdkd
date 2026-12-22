import { randomUUID } from 'node:crypto';
import { getLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { safeStringify } from '../../utils/aws-failure-text.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import { classifyHandleUrl, WaitConditionSignalStore } from '../wait-condition-signal-store.js';
import { isLegacyHandleId, LEGACY_HANDLE_ID_PREFIX } from '../wait-condition-handle-id.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
} from '../../types/resource.js';

export class WaitConditionHandleProvider implements ResourceProvider {
  private logger = getLogger().child('WaitConditionHandleProvider');

  // The explicit `[]` literal keeps this parseable by scripts/gen-property-coverage.ts.
  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::CloudFormation::WaitConditionHandle', new Set<string>([])],
  ]);

  private readonly signals: WaitConditionSignalStore;

  constructor(signals: WaitConditionSignalStore = new WaitConditionSignalStore()) {
    this.signals = signals;
  }

  async create(
    logicalId: string,
    resourceType: string,
    _properties: Record<string, unknown>
  ): Promise<ResourceCreateResult> {
    let issued: Awaited<ReturnType<WaitConditionSignalStore['issueSignalUrl']>>;
    try {
      issued = await this.signals.issueSignalUrl(logicalId);
    } catch (error) {
      throw markNonRetryable(
        new ProvisioningError(
          `Failed to issue the signal URL for WaitConditionHandle ${logicalId}: ${
            error instanceof Error ? error.message : safeStringify(error)
          }`,
          resourceType,
          logicalId,
          undefined,
          error instanceof Error ? error : undefined
        )
      );
    }
    // Log the key only: the URL is a bearer credential.
    this.logger.debug(
      safeMsg`Issued WaitConditionHandle ${logicalId} signal URL for ${issued.key}`
    );
    if (issued.limitedByCredentials) {
      this.logger.warn(
        safeMsg`WaitConditionHandle ${logicalId}: its signal URL is signed with temporary credentials and stops accepting signals at ${issued.expiresAt.toISOString()}. Deploy with longer-lived credentials if anything signals it later than that.`
      );
    }
    return { physicalId: issued.url, attributes: {} };
  }

  /** No region guard: the handle addresses the state bucket, not a resource in the deploy region. */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    _context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    if (isLegacyHandleId(physicalId)) {
      const created = await this.create(logicalId, resourceType, properties);
      this.logger.warn(
        safeMsg`WaitConditionHandle ${logicalId}: issued a signal URL in place of the placeholder id an earlier cdkd recorded. Resources embedding the handle are updated to the new URL in this deploy (an EC2 instance's UserData change stops and starts it), and an instance that already booted does not run its user data again, so it signals only once it is replaced.`
      );
      return { physicalId: created.physicalId, wasReplaced: true, attributes: {} };
    }
    this.logger.debug(`No-op update for WaitConditionHandle ${logicalId}`);
    return { physicalId, wasReplaced: false, attributes: {} };
  }

  async delete(logicalId: string, physicalId: string, _resourceType: string): Promise<void> {
    let bucket: string;
    try {
      bucket = this.signals.requireBucket();
    } catch {
      this.logger.debug(
        `No state bucket configured; nothing to remove for WaitConditionHandle ${logicalId}`
      );
      return;
    }
    const verdict = classifyHandleUrl(physicalId, bucket);
    if (verdict.kind !== 'ours') {
      this.logger.debug(`No cdkd signal object behind WaitConditionHandle ${logicalId}`);
      return;
    }
    await this.signals.deleteSignals(verdict.key);
  }

  async getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    throw new ProvisioningError(
      `AWS::CloudFormation::WaitConditionHandle has no Fn::GetAtt attributes (requested: ${attributeName})`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return [];
  }

  async readCurrentState(): Promise<Record<string, unknown>> {
    return {};
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const physicalId =
      input.knownPhysicalId ?? `${LEGACY_HANDLE_ID_PREFIX}${input.logicalId}-${randomUUID()}`;
    return { physicalId, attributes: {} };
  }
}
