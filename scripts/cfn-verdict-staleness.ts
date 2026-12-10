/**
 * Renders the body of the weekly "re-measure these CloudFormation verdicts"
 * issue from `cfn-verdicts.ts` (go-to-k/cdkd#8006), for
 * `.github/workflows/cfn-verdict-staleness.yml`.
 *
 * Prints nothing when no row is due, which the workflow reads as "close the
 * issue". `--today YYYY-MM-DD` replaces the clock, for tests.
 */
import { CFN_VERDICTS, MAX_AGE_DAYS, ageInDays, staleVerdicts, type CfnVerdict } from './cfn-verdicts.ts';

function cell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function age(row: CfnVerdict, today: string): string {
  return row.measuredOn === null ? 'never dated' : `${row.measuredOn} (${ageInDays(row.measuredOn, today)} days)`;
}

/** The issue body for `today`, or `''` when nothing is due. */
export function renderStaleVerdictIssue(rows: readonly CfnVerdict[], today: string): string {
  const stale = staleVerdicts(rows, today);
  if (stale.length === 0) return '';
  const lines = [
    `${stale.length} of the ${rows.length} CloudFormation verdicts in \`scripts/cfn-verdicts.ts\` are due for re-measurement (as of ${today}; limits: ${MAX_AGE_DAYS.runtime} days for \`runtime\`, ${MAX_AGE_DAYS['plan-time']} days for \`plan-time\`).`,
    '',
    'cdkd refuses or fails on each of these because a CloudFormation A/B showed CloudFormation failing the same way. Run each row\'s A/B again in a scratch account and region:',
    '',
    '- CloudFormation still fails: set the row\'s `measuredOn` to the day of the A/B.',
    '- CloudFormation now succeeds: fix cdkd to match, as #8000 did, and delete the row with its `cfn-verdict:` marker.',
    '',
    'This issue is regenerated weekly by `.github/workflows/cfn-verdict-staleness.yml`, and closed when no row is due. Background: #8006.',
    '',
    '| id | kind | measured | evidence | subject | re-measure |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of stale) {
    lines.push(
      `| \`${row.id}\` | ${row.kind} | ${age(row, today)} | ${row.evidence} | ${cell(row.subject)} (\`${row.file}\`) | ${cell(row.remeasure)} |`
    );
  }
  return `${lines.join('\n')}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const flag = process.argv.indexOf('--today');
  const today = flag === -1 ? new Date().toISOString().slice(0, 10) : process.argv[flag + 1];
  if (today === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    process.stderr.write('usage: node scripts/cfn-verdict-staleness.ts [--today YYYY-MM-DD]\n');
    process.exit(2);
  }
  process.stdout.write(renderStaleVerdictIssue(CFN_VERDICTS, today));
}
