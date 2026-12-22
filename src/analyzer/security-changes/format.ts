import { bold, gray, green, red, yellow } from '../../utils/colors.js';
import type { SecurityChanges } from '../security-changes.js';
import type { DiffableCollection, Json, SecurityGroupRule, SsoElement } from './model.js';

function withHeader(
  color: boolean,
  header: string[],
  rows: string[][],
  then: (row: string[]) => number = () => 0
): string[][] {
  rows.sort((a, b) => {
    const keyA = sortKey(a, color);
    const keyB = sortKey(b, color);
    if (keyA < keyB) return -1;
    if (keyB < keyA) return 1;
    return then(a) - then(b);
  });
  return [header, ...rows];
}

/**
 * With colors, rows sort including chalk's color codes, as in the AWS CDK CLI: removals before
 * additions.
 */
function sortKey(row: string[], color: boolean): string {
  const open = !color ? '' : row[0] === '-' ? '\u001b[31m' : row[0] === '+' ? '\u001b[32m' : '';
  if (open === '' || row[1] === '') return row[1]!;
  const close = '\u001b[39m';
  return open + row[1]!.replace(/\r?\n/g, (m) => close + m + open) + close;
}

type SourceColumn = (logicalId?: string) => string[];

function summarizeStatements(
  changes: SecurityChanges,
  color: boolean,
  source: SourceColumn
): string[][] {
  const { statements } = changes;
  const rows = [
    ...statements.additions.map((s) => ['+', ...s.render(), ...source(statements.sourceOf(s))]),
    ...statements.removals.map((s) => ['-', ...s.render(), ...source(statements.sourceOf(s))]),
  ];
  return withHeader(
    color,
    ['', 'Resource', 'Effect', 'Action', 'Principal', 'Condition', ...source()],
    rows
  );
}

function summarizeManagedPolicies(
  changes: SecurityChanges,
  color: boolean,
  source: SourceColumn
): string[][] {
  const { managedPolicies } = changes;
  const rows = [
    ...managedPolicies.additions.map((a) => [
      '+',
      a.identityArn,
      a.managedPolicyArn,
      ...source(managedPolicies.sourceOf(a)),
    ]),
    ...managedPolicies.removals.map((a) => [
      '-',
      a.identityArn,
      a.managedPolicyArn,
      ...source(managedPolicies.sourceOf(a)),
    ]),
  ];
  return withHeader(color, ['', 'Resource', 'Managed Policy ARN', ...source()], rows);
}

function ssoRows(
  collection: DiffableCollection<SsoElement>,
  cells: (f: Json) => string[]
): string[][] {
  return [
    ...collection.additions.map((e) => ['+', ...cells(e.fields)]),
    ...collection.removals.map((e) => ['-', ...cells(e.fields)]),
  ];
}

function formatManagedPolicyRef(s: Json): string {
  return `Name: ${s?.Name || ''}, Path: ${s?.Path || ''}`;
}

function summarizeSsoPermissionSets(changes: SecurityChanges, color: boolean): string[][] {
  const boundary = (pb: Json): string => {
    if (pb?.ManagedPolicyArn !== undefined)
      return `ManagedPolicyArn: ${pb?.ManagedPolicyArn || ''}`;
    if (pb?.CustomerManagedPolicyReference !== undefined) {
      return `CustomerManagedPolicyReference: {\n  ${formatManagedPolicyRef(pb?.CustomerManagedPolicyReference)}\n}`;
    }
    return '';
  };
  const rows = ssoRows(changes.ssoPermissionSets, (f) => [
    f.cfnLogicalId || '',
    f.ssoInstanceArn || '',
    f.name || '',
    boundary(f.ssoPermissionsBoundary),
    f.ssoCustomerManagedPolicyReferences?.map(formatManagedPolicyRef).join('\n') || '',
  ]);
  return withHeader(
    color,
    [
      '',
      'Resource',
      'InstanceArn',
      'PermissionSet name',
      'PermissionsBoundary',
      'CustomerManagedPolicyReferences',
    ],
    rows
  );
}

function summarizeSsoInstanceACAConfigs(changes: SecurityChanges, color: boolean): string[][] {
  const attribute = (aca: Json): string =>
    `Key: ${aca?.Key}, Values: [${aca?.Value?.Source.join(', ')}]`;
  const rows = ssoRows(changes.ssoInstanceACAConfigs, (f) => [
    f.cfnLogicalId || '',
    f.ssoInstanceArn || '',
    f.accessControlAttributes?.map(attribute).join('\n') || '',
  ]);
  return withHeader(color, ['', 'Resource', 'InstanceArn', 'AccessControlAttributes'], rows);
}

function summarizeSsoAssignments(changes: SecurityChanges, color: boolean): string[][] {
  const rows = ssoRows(changes.ssoAssignments, (f) => [
    f.cfnLogicalId || '',
    f.ssoInstanceArn || '',
    f.permissionSetArn || '',
    f.principalId || '',
    f.principalType || '',
    f.targetId || '',
    f.targetType || '',
  ]);
  return withHeader(
    color,
    [
      '',
      'Resource',
      'InstanceArn',
      'PermissionSetArn',
      'PrincipalId',
      'PrincipalType',
      'TargetId',
      'TargetType',
    ],
    rows
  );
}

function summarizeSecurityGroups(
  changes: SecurityChanges,
  color: boolean,
  source: SourceColumn
): string[][] {
  const render =
    (sign: string, dir: 'In' | 'Out') =>
    (rule: SecurityGroupRule): string[] => [
      sign,
      `${rule.groupId}`,
      dir,
      rule.describeProtocol(),
      rule.describePeer(),
      ...source((dir === 'In' ? changes.ingress : changes.egress).sourceOf(rule)),
    ];
  const rows = [
    ...changes.ingress.additions.map(render('+', 'In')),
    ...changes.egress.additions.map(render('+', 'Out')),
    ...changes.ingress.removals.map(render('-', 'In')),
    ...changes.egress.removals.map(render('-', 'Out')),
  ];
  return withHeader(color, ['', 'Group', 'Dir', 'Protocol', 'Peer', ...source()], rows, (row) =>
    row[2]!.indexOf('In') > -1 ? 0 : 1
  );
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text.replace(
    /(?:\p{Regional_Indicator}{2}|\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)\p{Emoji_Modifier}?(?:\u200D(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F?)\p{Emoji_Modifier}?)*/gu,
    '  '
  )) {
    const code = ch.codePointAt(0)!;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    if (code >= 0x300 && code <= 0x36f) continue;
    width += isFullwidth(code) ? 2 : 1;
  }
  return width;
}

function isFullwidth(c: number): boolean {
  return (
    c >= 0x1100 &&
    (c <= 0x115f ||
      c === 0x2329 ||
      c === 0x232a ||
      (c >= 0x2e80 && c <= 0x3247 && c !== 0x303f) ||
      (c >= 0x3250 && c <= 0x4dbf) ||
      (c >= 0x4e00 && c <= 0xa4c6) ||
      (c >= 0xa960 && c <= 0xa97c) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe10 && c <= 0xfe19) ||
      (c >= 0xfe30 && c <= 0xfe6b) ||
      (c >= 0xff01 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1b000 && c <= 0x1b001) ||
      (c >= 0x1f200 && c <= 0x1f251) ||
      (c >= 0x20000 && c <= 0x3fffd))
  );
}

function formatTable(cells: string[][], color: boolean): string {
  const paint = (fn: (text: string) => string) => (color ? fn : (text: string) => text);
  const lines = cells.map((row) => row.map((cell) => String(cell).split('\n')));
  const widths = cells[0]!.map((_, i) =>
    Math.max(...lines.map((row) => Math.max(...row[i]!.map(displayWidth))))
  );
  const rule = (left: string, join: string, right: string): string =>
    paint(gray)(left + widths.map((w) => '─'.repeat(w + 2)).join(join) + right);
  const bar = paint(gray)('│');
  const out: string[] = [rule('┌', '┬', '┐')];
  lines.forEach((row, r) => {
    if (r > 0 && (r === 1 || sortKey(cells[r - 1]!, color) !== sortKey(cells[r]!, color))) {
      out.push(rule('├', '┼', '┤'));
    }
    const sign = r === 0 ? '' : cells[r]![0];
    const tint = paint(sign === '+' ? green : sign === '-' ? red : (text: string) => text);
    const height = Math.max(...row.map((cell) => cell.length));
    for (let l = 0; l < height; l++) {
      const cellsOut = row.map((cell, i) => {
        const text = cell[l] ?? '';
        return (
          ' ' + (text === '' ? '' : tint(text)) + ' '.repeat(widths[i]! - displayWidth(text)) + ' '
        );
      });
      out.push(bar + cellsOut.join(bar) + bar);
    }
  });
  out.push(rule('└', '┴', '┘'));
  return out.join('\n');
}

export function formatSecurityChanges(
  changes: SecurityChanges,
  logicalToPath: Readonly<Record<string, string>> = {},
  color: boolean = stdoutSupportsColor(),
  describeSource?: (logicalId: string) => string
): string {
  if (!changes.permissionsAnyChanges) return '';
  const source: SourceColumn = (id) =>
    describeSource === undefined ? [] : [id === undefined ? 'Defined in' : describeSource(id)];
  const paint = (fn: (text: string) => string) => (color ? fn : (text: string) => text);
  const substitute = (source: string): string =>
    source.replace(/\$\{([^.}]+)(.[^}]+)?\}/gi, (_m, logId: string, suffix?: string) => {
      const path = Object.hasOwn(logicalToPath, logId) ? logicalToPath[logId] : undefined;
      return '${' + ((path && normalizePath(path)) || logId) + (suffix || '') + '}';
    });
  let out = '';
  const section = (title: string): void => {
    out += `${paint(bold)(title)}\n`;
  };
  const table = (rows: string[][]): void => {
    // A construct ID can itself contain a literal `${...}`.
    const sourceIndex = rows[0]!.indexOf('Defined in');
    out +=
      formatTable(
        rows.map((row) => row.map((cell, i) => (i === sourceIndex ? cell : substitute(cell)))),
        color
      ) + '\n';
  };
  if (changes.statements.hasChanges) {
    section('IAM Statement Changes');
    table(summarizeStatements(changes, color, source));
  }
  if (changes.managedPolicies.hasChanges) {
    section('IAM Policy Changes');
    table(summarizeManagedPolicies(changes, color, source));
  }
  if (
    changes.ssoPermissionSets.hasChanges ||
    changes.ssoInstanceACAConfigs.hasChanges ||
    changes.ssoAssignments.hasChanges
  ) {
    section('IAM Identity Center Changes');
    if (changes.ssoPermissionSets.hasChanges) table(summarizeSsoPermissionSets(changes, color));
    if (changes.ssoInstanceACAConfigs.hasChanges)
      table(summarizeSsoInstanceACAConfigs(changes, color));
    if (changes.ssoAssignments.hasChanges) table(summarizeSsoAssignments(changes, color));
  }
  if (changes.securityGroupsHaveChanges) {
    section('Security Group Changes');
    table(summarizeSecurityGroups(changes, color, source));
  }
  out += `${paint(yellow)('(NOTE: There may be security-related changes not in this list. See https://github.com/aws/aws-cdk/issues/1299)')}\n`;
  out += '\n';
  return out;
}

function normalizePath(p: string): string {
  if (p.startsWith('/')) p = p.slice(1);
  let parts = p.split('/');
  if (parts.length > 1) {
    parts = parts.slice(1);
    if (parts.length > 1) {
      const last = parts[parts.length - 1];
      if (last === 'Resource' || last === 'Default') parts = parts.slice(0, parts.length - 1);
    }
    p = parts.join('/');
  }
  return p;
}

export function stdoutSupportsColor(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  isTTY: boolean = process.stdout.isTTY === true,
  platform: string = process.platform
): boolean {
  const terminator = argv.indexOf('--');
  const hasFlag = (flag: string): boolean => {
    const position = argv.indexOf(`--${flag}`);
    return position !== -1 && (terminator === -1 || position < terminator);
  };
  let force: number | undefined;
  if (['no-color', 'no-colors', 'color=false', 'color=never'].some(hasFlag)) force = 0;
  else if (['color', 'colors', 'color=true', 'color=always'].some(hasFlag)) force = 1;
  const forceEnv = env['FORCE_COLOR'];
  if (forceEnv !== undefined) {
    if (forceEnv === 'true') force = 1;
    else if (forceEnv === 'false') force = 0;
    else force = forceEnv.length === 0 ? 1 : Math.min(parseInt(forceEnv, 10), 3);
  }
  if (force === 0) return false;
  if (['color=16m', 'color=full', 'color=truecolor', 'color=256'].some(hasFlag)) return true;
  if (!isTTY && force === undefined) return false;
  const min = force || 0;
  if (env['TERM'] === 'dumb') return min > 0;
  if (platform === 'win32') return true;
  if ('CI' in env) {
    return (
      ['TRAVIS', 'CIRCLECI', 'APPVEYOR', 'GITLAB_CI', 'GITHUB_ACTIONS', 'BUILDKITE'].some(
        (sign) => sign in env
      ) ||
      env['CI_NAME'] === 'codeship' ||
      min > 0
    );
  }
  if ('TEAMCITY_VERSION' in env) {
    return /^(9\.(0*[1-9]\d*)\.|\d{2,}\.)/.test(env['TEAMCITY_VERSION'] ?? '');
  }
  if (env['COLORTERM'] === 'truecolor') return true;
  if (env['TERM_PROGRAM'] === 'iTerm.app' || env['TERM_PROGRAM'] === 'Apple_Terminal') return true;
  const term = env['TERM'] ?? '';
  if (/-256(color)?$/i.test(term)) return true;
  if (/^screen|^xterm|^vt100|^vt220|^rxvt|color|ansi|cygwin|linux/i.test(term)) return true;
  if ('COLORTERM' in env) return true;
  return min > 0;
}
