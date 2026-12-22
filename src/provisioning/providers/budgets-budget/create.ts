import { CreateBudgetCommand, type Budget } from '@aws-sdk/client-budgets';
import type { BudgetsBudgetProvider } from '../budgets-budget-provider.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';

export function createPreflight(
  this: BudgetsBudgetProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  mask: MaskerFn;
  name: string;
  lists: ReturnType<BudgetsBudgetProvider['readDesiredLists']>;
  budget: Budget;
} {
  const mask = maskerOrIdentity(context?.maskSecrets);

  const rawBudget = (properties['Budget'] ?? {}) as Record<string, unknown>;
  const rawName = rawBudget['BudgetName'];
  // A user BudgetName passes through verbatim: sanitizing or prefixing would desync the physical
  // id from the template.
  const name =
    typeof rawName === 'string' && rawName.length > 0
      ? rawName
      : generatedNameFor('AWS::Budgets::Budget', logicalId);

  const lists = this.readDesiredLists(
    logicalId,
    resourceType,
    {
      NotificationsWithSubscribers: properties['NotificationsWithSubscribers'],
      ResourceTags: properties['ResourceTags'],
    },
    undefined
  );

  let budget: Budget;
  try {
    budget = this.toSdkBudget(properties['Budget'], name, logicalId, resourceType, mask);
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    throw this.wrapBudgetError(mask, error, 'create', logicalId, resourceType, undefined);
  }
  return { mask, name, lists, budget };
}

export async function create(
  this: BudgetsBudgetProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating budget ${logicalId}`);
  const { mask, name, lists, budget } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  try {
    const accountId = await this.resolveAccountId();
    const notifications = this.toSdkNotificationsWithSubscribers(
      lists.NotificationsWithSubscribers
    );
    const resourceTags = this.toSdkResourceTags(lists.ResourceTags);
    // Resolve the ARN before CreateBudget so nothing can fail once the budget exists.
    const arn = await this.budgetArn(accountId, name);

    await this.getCreateClient().send(
      new CreateBudgetCommand({
        AccountId: accountId,
        Budget: budget,
        ...(notifications.length > 0 && { NotificationsWithSubscribers: notifications }),
        ...(resourceTags.length > 0 && { ResourceTags: resourceTags }),
      })
    );

    this.logger.debug(`Successfully created budget ${logicalId}: ${name}`);
    return {
      physicalId: name,
      attributes: {
        Arn: arn,
      },
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    throw this.wrapBudgetError(mask, error, 'create', logicalId, resourceType, undefined);
  }
}
