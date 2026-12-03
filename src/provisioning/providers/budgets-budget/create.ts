import { CreateBudgetCommand, type Budget } from '@aws-sdk/client-budgets';
import type { BudgetsBudgetProvider } from '../budgets-budget-provider.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';

/**
 * `create()`'s pre-flight: every check it makes on the bag before any AWS
 * call, and the reads the create then uses. It makes no call, so a
 * destroy-then-create replacement runs it BEFORE deleting the old budget
 * (`refuseCreate`, go-to-k/cdkd#7627).
 */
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
  // Issue #2178: `toSdkDate` quotes the offending `TimePeriod` value back at
  // the user, and `properties` arrives RESOLVED. Absent means unmasked, the
  // back-compatible default the SecretMaskingContext contract mandates.
  const mask = maskerOrIdentity(context?.maskSecrets);

  const rawBudget = (properties['Budget'] ?? {}) as Record<string, unknown>;
  const rawName = rawBudget['BudgetName'];
  // A user-supplied BudgetName is a user contract: Budgets accepts nearly
  // every printable character except `:` and `\`, so it passes through
  // VERBATIM (no sanitize, no stack prefix) — running it through the name
  // generator would silently mutate names like "My Team Budget" and desync
  // the physical id from the template (breaking import's explicit-name
  // lookup). Only the logical-id fallback goes through the conservative
  // generator, under the rule a Cloud Control create fills the same name by.
  const name =
    typeof rawName === 'string' && rawName.length > 0
      ? rawName
      : generatedNameFor('AWS::Budgets::Budget', logicalId);

  // go-to-k/cdkd#3989: refused before any call, so a malformed list never
  // creates a budget missing the alerts or tags the template declares.
  const lists = this.readDesiredLists(
    logicalId,
    resourceType,
    {
      NotificationsWithSubscribers: properties['NotificationsWithSubscribers'],
      ResourceTags: properties['ResourceTags'],
    },
    undefined
  );

  // The `Budget` mapping refuses a missing / malformed Budget and an
  // unreadable `TimePeriod` before any call. A non-cdkd throw is wrapped the
  // way `create()`'s catch wraps it.
  let budget: Budget;
  try {
    budget = this.toSdkBudget(properties['Budget'], name, logicalId, resourceType, mask);
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    throw this.wrapBudgetError(mask, error, 'create', logicalId, resourceType, undefined);
  }
  return { mask, name, lists, budget };
}

/**
 * Create a budget via `CreateBudget` (a single call carries the budget,
 * its notifications with subscribers, and resource tags — no post-create
 * wiring to clean up on partial failure).
 */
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
    // Read before CreateBudget, so nothing can fail once the budget exists
    // (go-to-k/cdkd#4583).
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
