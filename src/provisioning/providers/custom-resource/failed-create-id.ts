import { randomBytes } from 'node:crypto';
import {
  reportCreatedResource,
  reportedCreatedResource,
  retractCreatedResource,
} from '../../created-resource-sink.js';
import { getCurrentStackName } from '../../resource-name.js';

/**
 * A Create that fails may have made something, and only its handler can remove it: the rollback
 * sends a Delete, as CloudFormation does, with a generated id until the handler answers one.
 * Returns the undo for a request AWS refused to deliver.
 */
export function reportUnansweredCreate(logicalId: string, resourceType: string): () => void {
  if (reportedCreatedResource(logicalId, resourceType) !== undefined) return () => {};
  const suffix = randomBytes(6).toString('hex').toUpperCase();
  const physicalId = [getCurrentStackName(), logicalId, suffix].filter(Boolean).join('-');
  reportCreatedResource(logicalId, resourceType, physicalId);
  return () => retractCreatedResource(logicalId, resourceType, physicalId);
}

/** A 4xx never ran the handler; any other failure may have. */
export function refusedDelivery(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null | undefined)
    ?.$metadata?.httpStatusCode;
  return typeof status === 'number' && status >= 400 && status < 500;
}
