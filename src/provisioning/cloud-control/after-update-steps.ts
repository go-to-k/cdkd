import type { CloudControlClient } from '@aws-sdk/client-cloudcontrol';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import {
  removesSystemTableIntegration,
  stopSystemTablePublishing,
} from './redshift-system-tables.js';
import { removeDroppedListEntries } from './list-entry-removals.js';
import { moveReceiptRuleToHead, removesReceiptRuleAfter } from './ses-receipt-rule-position.js';

/**
 * Removals Cloud Control cannot make. They run after the whole update, which returns early when
 * only the removed key changed.
 */
export async function applyRemovalAfterUpdate(
  resourceType: string,
  previous: Record<string, unknown>,
  desired: Record<string, unknown>,
  step: {
    logicalId: string;
    physicalId: string;
    context: UpdateContext | undefined;
    result: ResourceUpdateResult;
    region: () => Promise<string | undefined>;
    cloudControl: Pick<CloudControlClient, 'send'>;
    debug: (message: string) => void;
    warn: (message: string) => void;
  }
): Promise<ResourceUpdateResult> {
  if (removesSystemTableIntegration(resourceType, previous, desired, step.context)) {
    return stopSystemTablePublishing(step);
  }
  if (removesReceiptRuleAfter(resourceType, previous, desired, step.context)) {
    return moveReceiptRuleToHead(step);
  }
  return removeDroppedListEntries(resourceType, previous, desired, step);
}
