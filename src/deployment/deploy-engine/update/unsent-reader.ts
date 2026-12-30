import { TemplateParser } from '../../../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange } from '../../../types/state.js';
import type { DeployEngine, ProvisionCounts } from '../../deploy-engine.js';

/** Whether a resource was planned only for what it reads, and none of that was sent. */
export function readsNothingSent(
  engine: Pick<DeployEngine, 'noEchoRun' | 'replacementRun'>,
  { logicalId, onlyIfReadMoves }: ResourceChange,
  template: CloudFormationTemplate | undefined
): boolean {
  if (onlyIfReadMoves !== true) return false;
  const { plan } = engine.replacementRun;
  const properties = template?.Resources?.[logicalId]?.Properties;
  return [...new TemplateParser().extractReferences(properties)].every(
    (id) =>
      id === logicalId ||
      (plan?.get(id)?.changeType ?? 'NO_CHANGE') === 'NO_CHANGE' ||
      engine.noEchoRun.updatesNotSent.has(id)
  );
}

export function skipUnsentReader(
  engine: Pick<DeployEngine, 'noEchoRun'>,
  logicalId: string,
  counts: ProvisionCounts | undefined
): void {
  engine.noEchoRun.updatesNotSent.add(logicalId);
  if (counts) counts.skipped++;
}
