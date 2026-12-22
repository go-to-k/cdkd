import { readFileSync } from 'node:fs';

export const WAIT_TABLE_HEADING = '## Wait behaviour by resource type';

const EXPECTED_HEADER = [
  'Resource type',
  '`--no-wait`',
  'Default',
  '`--full-wait`',
  'CloudFormation',
  'Terraform',
];

export interface WaitTableRow {
  type: string;
  fullWait: string;
}

const splitRow = (line: string): string[] => line.split('|').slice(1, -1).map((c) => c.trim());

/** Parse table rows, not section text: prose in the section also names resource types. */
export function readWaitTable(deployDocPath: string): WaitTableRow[] {
  return parseWaitTable(readFileSync(deployDocPath, 'utf8'));
}

export function parseWaitTable(md: string): WaitTableRow[] {
  const start = md.indexOf(WAIT_TABLE_HEADING);
  if (start < 0) {
    throw new Error(`cli-deploy.md must have a "${WAIT_TABLE_HEADING}" section`);
  }
  const rest = md.slice(start + 1);
  const next = rest.indexOf('\n## ');
  const section = next >= 0 ? rest.slice(0, next) : rest;

  // Take only the first contiguous run of pipe lines; filtering by column count could admit
  // another table in the section.
  const rows: WaitTableRow[] = [];
  let header: string[] | null = null;
  let rowCount = 0;
  let done = false;
  let fence: string | null = null;
  for (const line of section.split('\n')) {
    if (done) break;
    const fenceMark = /^ {0,3}(```+|~~~+)/.exec(line);
    if (fenceMark) {
      if (fence === null) fence = fenceMark[1]!;
      else if (line.trimStart().startsWith(fence)) fence = null;
      continue;
    }
    if (fence !== null) continue;
    if (!line.startsWith('|')) {
      if (header !== null) done = true;
      continue;
    }

    const cells = splitRow(line);
    if (header === null) {
      header = cells;
      continue;
    }
    const types = cells[0]?.match(/AWS::[A-Za-z0-9]+::[A-Za-z0-9]+/g) ?? [];
    if (types.length === 0) continue;
    rowCount += 1;
    for (const type of types) rows.push({ type, fullWait: cells[3] ?? '' });
  }

  // Check order matters: each failure must name its own cause.
  if (header === null) {
    throw new Error(
      `found no table under "${WAIT_TABLE_HEADING}" — the section was renamed or ` +
        `emptied, or an unclosed code fence swallowed it. These fences are ` +
        `measuring nothing.`
    );
  }
  if (header.join(' | ') !== EXPECTED_HEADER.join(' | ')) {
    throw new Error(
      `the wait table's columns moved: expected [${EXPECTED_HEADER.join(', ')}], ` +
        `found [${header.join(', ')}]. Both wait fences read by column index, ` +
        `so update this list in the same commit as the table.`
    );
  }
  if (rowCount < 10) {
    throw new Error(
      `parsed only ${rowCount} rows out of "${WAIT_TABLE_HEADING}" — the table's shape ` +
        `changed and these fences are measuring nothing.`
    );
  }
  return rows;
}
