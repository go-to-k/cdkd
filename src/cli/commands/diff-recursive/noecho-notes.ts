import { readsNoEchoSource } from '../../../deployment/secret-redaction.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange } from '../../../types/state.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { logger } from './logger.js';

/** What the deploy sends because of a NoEcho parameter. */
export function noteNoEchoMoves(stackName: string, heldText: string[], macMoved: string[]): void {
  if (heldText.length > 0) {
    logger.info(
      safeMsg`Stack ${displayStackName(stackName)}: ${heldText.sort().join(', ')} hold the text of a {{resolve:...}} reference that a NoEcho parameter holds, because an earlier cdkd sent the text: the deploy sends its value.`
    );
  }
  if (macMoved.length > 0) {
    logger.info(
      safeMsg`Stack ${displayStackName(stackName)}: ${macMoved.sort().join(', ')} read a NoEcho parameter whose value changed since the last deploy (its recorded MAC differs): the deploy sends it.`
    );
  }
}

export function noteUnchangedNoEchoReaders(
  stackName: string,
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  sources: Parameters<typeof readsNoEchoSource>[1]
): void {
  const readers = Object.keys(template.Resources ?? {}).filter(
    (logicalId) =>
      changes.get(logicalId)?.changeType === 'NO_CHANGE' &&
      readsNoEchoSource(template.Resources?.[logicalId]?.Properties, sources)
  );
  if (readers.length === 0) return;
  logger.info(
    safeMsg`Stack ${displayStackName(stackName)}: ${String(readers.length)} unchanged resource(s) read a NoEcho parameter, whose value state holds only as ***: the deploy compares it with AWS, and updates a resource whose value changed.`
  );
}
