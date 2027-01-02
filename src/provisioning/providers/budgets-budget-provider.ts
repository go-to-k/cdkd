import {
  BudgetsClient,
  DescribeBudgetCommand,
  type CreateNotificationCommand,
  type CreateSubscriberCommand,
  type DeleteNotificationCommand,
  type DeleteSubscriberCommand,
  type Budget,
  type Notification,
  type NotificationWithSubscribers,
  type ResourceTag,
  type Spend,
  type Subscriber,
  type TimePeriod,
} from '@aws-sdk/client-budgets';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { errorNamed, readGlobalAbsence } from '../resource-absence.js';
import type {
  ResourceNotFound,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
} from '../../types/resource.js';
import { maskDeep, maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { parseCfnTimestamp } from '../../utils/cfn-timestamp.js';
import { withoutRefusedEmptyLists } from '../refused-empty-lists.js';
import {
  canonicalizeBudgetDriftBag,
  isPlainRecord,
  type BudgetListKind,
} from './budgets-budget/shared.js';
import { create, createPreflight } from './budgets-budget/create.js';
import {
  update,
  readDesiredLists,
  addNotificationsOnly,
  createNotificationOrSubscribers,
  sendDeleteIdempotent,
  sendCreateIdempotent,
  reconcileNotifications,
  reconcileResourceTags,
} from './budgets-budget/update.js';
import { deleteImpl } from './budgets-budget/delete.js';
import {
  readCurrentState,
  listNotifications,
  listSubscribers,
  budgetFromSdk,
  canonicalizeDriftPair,
  importImpl,
} from './budgets-budget/read-state.js';

/**
 * Budgets is global: the SDK pins its endpoint. The deploy region on the client keeps the NotFound
 * region check working.
 */
export class BudgetsBudgetProvider implements ResourceProvider {
  private client: BudgetsClient | undefined;
  private createClient: BudgetsClient | undefined;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('BudgetsBudgetProvider');
  private accountIdPromise: Promise<string> | undefined;

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Budgets::Budget',
      new Set<string>(['Budget', 'NotificationsWithSubscribers', 'ResourceTags']),
    ],
  ]);

  getClient(): BudgetsClient {
    if (!this.client) {
      this.client = new BudgetsClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new BudgetsClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.client;
  }

  wrapBudgetError(
    mask: MaskerFn,
    error: unknown,
    verb: 'create' | 'update',
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined
  ): ProvisioningError {
    const cause = error instanceof Error ? error : undefined;
    return this.wrapMaskedError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to ${verb} budget ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }

  /**
   * Never put AWS error text in the thrown message: it is persisted and can name role ARNs. build
   * runs twice, so keep it side-effect free.
   */
  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    return markRedactedCause(
      build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`)
    );
  }

  getCreateClient(): BudgetsClient {
    this.getClient();
    return this.createClient as BudgetsClient;
  }

  resolveAccountId(): Promise<string> {
    if (!this.accountIdPromise) {
      this.accountIdPromise = (async (): Promise<string> => {
        try {
          const identity = await getAwsClients().sts.send(new GetCallerIdentityCommand({}));
          if (!identity.Account) {
            throw new Error('STS GetCallerIdentity returned no Account');
          }
          return identity.Account;
        } catch (error) {
          this.accountIdPromise = undefined;
          throw error;
        }
      })();
    }
    return this.accountIdPromise;
  }

  /**
   * Take the partition from the client's resolved region, not providerRegion, which can be unset
   * while the SDK resolves one.
   */
  async budgetArn(accountId: string, budgetName: string): Promise<string> {
    const region = await this.getClient().config.region();
    const { partition } = derivePartitionAndUrlSuffix(region ?? '');
    return `arn:${partition}:budgets::${accountId}:budget/${budgetName}`;
  }

  toSdkSpend(raw: unknown): Spend | undefined {
    if (raw === undefined || raw === null || typeof raw !== 'object') return undefined;
    const spend = raw as Record<string, unknown>;
    const amount = spend['Amount'];
    return {
      Amount:
        typeof amount === 'string'
          ? amount
          : typeof amount === 'number'
            ? String(amount)
            : undefined,
      Unit: spend['Unit'] as string | undefined,
    };
  }

  /** A date string with no offset is read as UTC, not local time. */
  toSdkDate(
    raw: unknown,
    field: string,
    logicalId: string,
    resourceType: string,
    mask: MaskerFn
  ): Date {
    let date: Date;
    if (typeof raw === 'number') {
      date = new Date(raw < 1e12 ? raw * 1000 : raw);
    } else if (typeof raw === 'string' && /^\d+$/.test(raw)) {
      const num = Number(raw);
      date = new Date(num < 1e12 ? num * 1000 : num);
    } else if (typeof raw === 'string') {
      date = parseCfnTimestamp(raw);
    } else {
      throw new ProvisioningError(
        `Invalid TimePeriod.${field} for budget ${logicalId}: expected a date string or epoch ` +
          `timestamp, got ${JSON.stringify(maskDeep(raw, mask))}`,
        resourceType,
        logicalId
      );
    }
    if (Number.isNaN(date.getTime())) {
      throw new ProvisioningError(
        `Invalid TimePeriod.${field} for budget ${logicalId}: ` +
          `${JSON.stringify(maskDeep(raw, mask))} is not a parseable date`,
        resourceType,
        logicalId
      );
    }
    return date;
  }

  toSdkBudget(
    raw: unknown,
    budgetName: string,
    logicalId: string,
    resourceType: string,
    mask: MaskerFn
  ): Budget {
    if (raw === undefined || raw === null || typeof raw !== 'object') {
      throw new ProvisioningError(
        `The Budget property is required for ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    const { Budget } = withoutRefusedEmptyLists(resourceType, { Budget: raw }, 'update');
    const src = Budget as Record<string, unknown>;
    const budget: Record<string, unknown> = { ...src, BudgetName: budgetName };

    if (src['BudgetLimit'] !== undefined) {
      budget['BudgetLimit'] = this.toSdkSpend(src['BudgetLimit']);
    }
    if (
      src['PlannedBudgetLimits'] !== undefined &&
      typeof src['PlannedBudgetLimits'] === 'object'
    ) {
      const limits: Record<string, Spend | undefined> = {};
      for (const [key, value] of Object.entries(
        src['PlannedBudgetLimits'] as Record<string, unknown>
      )) {
        limits[key] = this.toSdkSpend(value);
      }
      budget['PlannedBudgetLimits'] = limits;
    }
    if (src['TimePeriod'] !== undefined && typeof src['TimePeriod'] === 'object') {
      const rawPeriod = src['TimePeriod'] as Record<string, unknown>;
      const period: TimePeriod = {};
      if (rawPeriod['Start'] !== undefined) {
        period.Start = this.toSdkDate(rawPeriod['Start'], 'Start', logicalId, resourceType, mask);
      }
      if (rawPeriod['End'] !== undefined) {
        period.End = this.toSdkDate(rawPeriod['End'], 'End', logicalId, resourceType, mask);
      }
      budget['TimePeriod'] = period;
    }
    return budget as unknown as Budget;
  }

  toSdkNotification(raw: Record<string, unknown>): Notification {
    return {
      NotificationType: raw['NotificationType'] as Notification['NotificationType'],
      ComparisonOperator: raw['ComparisonOperator'] as Notification['ComparisonOperator'],
      Threshold: raw['Threshold'] !== undefined ? Number(raw['Threshold']) : undefined,
      ...(raw['ThresholdType'] !== undefined && {
        ThresholdType: raw['ThresholdType'] as Notification['ThresholdType'],
      }),
    };
  }

  toSdkSubscriber(raw: Record<string, unknown>): Subscriber {
    return {
      SubscriptionType: raw['SubscriptionType'] as Subscriber['SubscriptionType'],
      Address: raw['Address'] as string | undefined,
    };
  }

  toSdkNotificationsWithSubscribers(
    items: Record<string, unknown>[]
  ): NotificationWithSubscribers[] {
    return items.map((entry) => {
      const subscribers = entry['Subscribers'];
      return {
        Notification: this.toSdkNotification(entry['Notification'] as Record<string, unknown>),
        Subscribers: Array.isArray(subscribers)
          ? (subscribers as Record<string, unknown>[]).map((s) => this.toSdkSubscriber(s))
          : undefined,
      };
    });
  }

  notificationKey(n: Notification): string {
    return JSON.stringify([
      n.NotificationType,
      n.ComparisonOperator,
      n.Threshold,
      n.ThresholdType ?? 'PERCENTAGE',
    ]);
  }

  subscriberKey(s: Subscriber): string {
    return JSON.stringify([s.SubscriptionType, s.Address]);
  }

  toSdkResourceTags(items: Record<string, unknown>[]): ResourceTag[] {
    return items.map((tag) => {
      const value = tag['Value'];
      return {
        Key: tag['Key'] as string,
        Value:
          typeof value === 'string'
            ? value
            : typeof value === 'number' || typeof value === 'boolean'
              ? String(value)
              : '',
      };
    });
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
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

  readDesiredLists(
    logicalId: string,
    resourceType: string,
    values: Record<BudgetListKind, unknown>,
    physicalId: string | undefined
  ): Record<BudgetListKind, Record<string, unknown>[]> {
    return readDesiredLists.call(this, logicalId, resourceType, values, physicalId);
  }

  addNotificationsOnly(
    accountId: string,
    budgetName: string,
    list: NotificationWithSubscribers[]
  ): Promise<void> {
    return addNotificationsOnly.call(this, accountId, budgetName, list);
  }

  createNotificationOrSubscribers(
    accountId: string,
    budgetName: string,
    nws: NotificationWithSubscribers
  ): Promise<void> {
    return createNotificationOrSubscribers.call(this, accountId, budgetName, nws);
  }

  sendDeleteIdempotent(
    command: DeleteNotificationCommand | DeleteSubscriberCommand,
    what: string
  ): Promise<void> {
    return sendDeleteIdempotent.call(this, command, what);
  }

  sendCreateIdempotent(
    command: CreateNotificationCommand | CreateSubscriberCommand,
    what: string
  ): Promise<void> {
    return sendCreateIdempotent.call(this, command, what);
  }

  reconcileNotifications(
    accountId: string,
    budgetName: string,
    oldList: NotificationWithSubscribers[],
    newList: NotificationWithSubscribers[]
  ): Promise<void> {
    return reconcileNotifications.call(this, accountId, budgetName, oldList, newList);
  }

  reconcileResourceTags(
    accountId: string,
    budgetName: string,
    oldTags: ResourceTag[],
    newTags: ResourceTag[]
  ): Promise<void> {
    return reconcileResourceTags.call(this, accountId, budgetName, oldTags, newTags);
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  async getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    if (attributeName !== 'Arn') {
      throw new ProvisioningError(
        `Unknown attribute ${attributeName} for ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    try {
      const accountId = await this.resolveAccountId();
      await this.getClient().send(
        new DescribeBudgetCommand({ AccountId: accountId, BudgetName: physicalId })
      );
      return await this.budgetArn(accountId, physicalId);
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        maskerOrIdentity(undefined),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to resolve Arn for budget ${physicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  getDriftReadbackKeys(): string[] {
    return ['Budget', 'NotificationsWithSubscribers', 'ResourceTags'];
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties);
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Budgets::Budget') return undefined;
    if (!/^[^:\\]{1,100}$/.test(physicalId) || /^\**$/.test(physicalId)) return undefined;
    return readGlobalAbsence(
      async () => {
        const AccountId = await this.resolveAccountId();
        const { Budget } = await this.getClient().send(
          new DescribeBudgetCommand({ AccountId, BudgetName: physicalId })
        );
        return Budget?.BudgetName === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'NotFoundException')
    );
  }

  listNotifications(accountId: string, budgetName: string): Promise<Notification[] | undefined> {
    return listNotifications.call(this, accountId, budgetName);
  }

  listSubscribers(
    accountId: string,
    budgetName: string,
    notification: Notification
  ): Promise<Subscriber[] | undefined> {
    return listSubscribers.call(this, accountId, budgetName, notification);
  }

  budgetFromSdk(budget: Budget): Record<string, unknown> {
    return budgetFromSdk.call(this, budget);
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    return resourceType === 'AWS::Budgets::Budget' ? ['NotificationsWithSubscribers'] : [];
  }

  getDriftUnknownPaths(resourceType: string, properties?: Record<string, unknown>): string[] {
    if (resourceType !== 'AWS::Budgets::Budget') return [];
    const budget = properties?.['Budget'];
    if (!isPlainRecord(budget)) return [];
    const paths: string[] = [];
    if (budget['AutoAdjustData'] != null || budget['PlannedBudgetLimits'] != null) {
      paths.push('Budget.BudgetLimit');
    }
    if (budget['FilterExpression'] != null || budget['Metrics'] != null) {
      if (budget['CostTypes'] != null) paths.push('Budget.CostTypes');
      if (budget['CostFilters'] != null) paths.push('Budget.CostFilters');
    }
    return paths;
  }

  canonicalizeDriftProperties(
    resourceType: string,
    side: Record<string, unknown>
  ): Record<string, unknown> {
    return resourceType === 'AWS::Budgets::Budget' ? canonicalizeBudgetDriftBag(side) : side;
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
