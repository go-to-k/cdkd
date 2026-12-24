import { Option } from 'commander';
import { formatChangeCounts, formatDestructiveChange } from '../../analyzer/destructive-changes.js';
import type {
  DeploymentApprovalRequest,
  DeploymentApprover,
  RequireApprovalLevel,
} from '../../deployment/deploy-engine/options.js';
import { displayIdent } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { getLiveRenderer } from '../../utils/live-renderer.js';
import { loadCdkJson } from '../config-loader.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { confirmOrRefuse, serializePrompt } from './confirm-prompt.js';

export const REQUIRE_APPROVAL_VALUES = [
  'never',
  'any-change',
  'broadening',
  'destructive',
] as const;

export const requireApprovalOption = new Option(
  '--require-approval <level>',
  'What changes require manual approval before they are deployed: "never" (default), "any-change", "broadening" (a change that broadens IAM permissions or security-group rules), or "destructive" (a change that replaces, deletes or orphans an existing resource). Both "broadening" and "destructive" check nested stacks too. Without a terminal the deploy fails instead of asking, unless --yes is given. Also read from "requireApproval" in cdk.json.'
).choices(REQUIRE_APPROVAL_VALUES);

export function resolveRequireApproval(
  cliValue: RequireApprovalLevel | undefined,
  cdkJson: { requireApproval?: unknown } | null = loadCdkJson()
): RequireApprovalLevel {
  if (cliValue !== undefined) return cliValue;
  const configured = cdkJson?.requireApproval;
  if (configured === undefined) return 'never';
  if ((REQUIRE_APPROVAL_VALUES as readonly unknown[]).includes(configured)) {
    return configured as RequireApprovalLevel;
  }
  throw new CdkdError(
    `cdk.json "requireApproval" must be one of ${REQUIRE_APPROVAL_VALUES.join(', ')}, got: ${displayIdent(typeof configured === 'string' ? configured : JSON.stringify(configured))}`,
    'INVALID_REQUIRE_APPROVAL'
  );
}

/**
 * Serialize prompts (stacks deploy concurrently) and write to the terminal directly: the logger's
 * per-stack buffer flushes only after the deploy.
 */
export function createApprovalPrompter(options: { yes: boolean }): DeploymentApprover {
  if (options.yes) {
    return Object.assign(() => Promise.resolve(true), { autoApproves: true as const });
  }
  return (request) => {
    return serializePrompt(() =>
      getLiveRenderer().suspendWhile(async () => {
        process.stdout.write(renderApprovalRequest(request));
        return confirmOrRefuse('Do you wish to deploy these changes?', {
          refusal:
            `Deployment of stack ${displayIdent(request.stackName)} requires approval ` +
            `(--require-approval=${request.level}), but stdin is not interactive. ` +
            `Review the changes with ${proseQuoted(cdkdRemedy('cdkd diff'))}. ` +
            (canBeAllowed(request)
              ? `To let expected changes through, add them to "allowChange" in cdk.json, such as "${request.level}=<construct path>", or pass --allow-change. `
              : '') +
            `Re-run with --yes to deploy everything without asking.`,
          suffix: ' (y/n) ',
        });
      })
    );
  };
}

/** Whether an `allowChange` rule can stop this question from coming back. */
function canBeAllowed(request: DeploymentApprovalRequest): boolean {
  if (request.level === 'broadening') return true;
  if (request.outputsMayChange) return false;
  if (request.level === 'any-change') return Object.values(request.counts).some((n) => n > 0);
  return request.destructiveChanges.some(
    (change) => change.oldCopy !== true && change.resourceType !== 'AWS::CloudFormation::Stack'
  );
}

export function renderApprovalRequest(request: DeploymentApprovalRequest): string {
  const lines: string[] = [''];
  if (request.allowedChanges !== undefined) {
    lines.push(request.allowedChanges.trimEnd(), '');
  }
  if (request.securityChanges !== undefined && request.securityChanges !== '') {
    lines.push(request.securityChanges.replace(/\n+$/, ''));
    lines.push('');
  }
  if (request.destructiveChanges.length > 0 && request.level !== 'broadening') {
    lines.push('Destructive changes:');
    for (const change of request.destructiveChanges) {
      lines.push(`  ${formatDestructiveChange(change)}`);
    }
    lines.push('');
  }
  lines.push(
    request.outputsMayChange
      ? `Stack ${displayIdent(request.stackName)}: its Outputs may change. --allow-change covers resource changes only.`
      : request.outputsOnly
        ? `Stack ${displayIdent(request.stackName)}: no resource changes${request.destructiveChanges.length > 0 ? ' besides the old resources above' : ''}; its Outputs change.`
        : `Stack ${displayIdent(request.stackName)}: ${formatChangeCounts({ orphan: 0, ...request.counts })}.`
  );
  lines.push(
    request.level === 'destructive'
      ? `Stack includes destructive updates and "--require-approval" is set to 'destructive'.`
      : request.level === 'broadening'
        ? `Stack includes security-sensitive updates and "--require-approval" is set to 'broadening'.`
        : `Stack includes updates and "--require-approval" is set to 'any-change'.`
  );
  return `${lines.join('\n')}\n`;
}
