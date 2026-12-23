import type { FailureToDiagnose } from '../../diagnosis/target.js';
import { outsideEnclosingDeadlines } from '../../resource-deadline.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { stackSecretNameMasker } from '../masking.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';

/** The rollback waits for this, holding the stack lock. */
export const DEPLOY_DIAGNOSIS_BUDGET_MS = 15_000;

/**
 * Runs before the rollback, which deletes what is looked at here, and after its journal is
 * written, so a crash in between stays resumable. Never throws.
 */
export async function diagnoseBeforeRollback(
  engine: DeployEngine,
  stackName: string,
  failures: readonly FailureToDiagnose[]
): Promise<void> {
  if (failures.length === 0) return;
  try {
    const { investigateFailures, renderSections } = await import('../../diagnosis/run.js');
    engine.logger.info(
      safeMsg`Looking up why the deployment failed (at most ${DEPLOY_DIAGNOSIS_BUDGET_MS / 1000} seconds)...`
    );
    const inherited = engine.options.inheritedSecrets;
    const { diagnosed, end, omitted } = await outsideEnclosingDeadlines(() =>
      investigateFailures(failures, {
        region: engine.stackRegion,
        mask: stackSecretNameMasker(engine.secretsRun, [inherited]),
        budgetMs: DEPLOY_DIAGNOSIS_BUDGET_MS,
      })
    );
    for (const { failure, sections } of diagnosed) {
      if (sections.length === 0) continue;
      const head = safeMsg`Diagnosis of ${failure.logicalId} (${failure.resourceType}):`;
      // Every section line is already masked and stripped of control characters.
      engine.logger.warn([head, ...renderSections(sections, '  ')].join('\n'));
    }
    if (end === 'interrupted') return;
    const root = (engine.options.parentStackInfo?.parentStack ?? stackName).split('~')[0]!;
    const again = pasteableCommand('cdkd diagnose', [{ value: root, hole: 'stack' }]).command;
    engine.logger.info(
      (end === 'timed-out' ? 'The lookup hit its time limit. ' : '') +
        (omitted > 0 ? safeMsg`${omitted} more failure(s) were not looked up. ` : '') +
        (diagnosed.some((d) => d.sections.length > 0)
          ? 'Log lines can hold secrets cdkd does not know, so check them before sharing. '
          : '') +
        safeMsg`To look again later, CloudTrail included: ${again}`
    );
  } catch (error) {
    engine.logger.debug(
      safeMsg`Failure diagnosis stopped: ${error instanceof Error ? error.name : 'Error'}`
    );
  }
}
