/**
 * The oracle is a captured fixture, not a live `aws` call, which would skip silently on machines
 * without the CLI.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  joinContinuedLines,
  splitShellCommands,
  stripTrailingComment,
} from './check-integ-cli-flags.js';

export const ALLOW_MARKER = 'allow-unavailable-aws-command:';

export interface AwsInvocation {
  line: number;
  service: string;
  verb: string;
  raw: string;
  allowed: boolean;
}

const NAME = /^[a-z][a-z0-9-]*$/;

/**
 * Split on quotes and shell punctuation so `"$(aws` yields `aws`; keep `-./:` inside tokens so
 * flags, ARNs and s3:// stay whole.
 */
const TOKEN_SEPARATOR = /[^A-Za-z0-9._/:-]+/;

const VALUE_TAKING_GLOBAL_OPTIONS: ReadonlySet<string> = new Set([
  '--region',
  '--profile',
  '--endpoint-url',
  '--output',
  '--query',
  '--color',
  '--ca-bundle',
  '--cli-read-timeout',
  '--cli-connect-timeout',
  '--cli-binary-format',
  // List every value-taking global: a missed one puts its value in the service slot and the
  // invocation silently vanishes.
  '--metadata-service-timeout',
  '--metadata-service-num-attempts',
]);

function skipOptions(tokens: string[], start: number): number {
  let k = start;
  while (k < tokens.length && tokens[k]!.startsWith('-')) {
    const flag = tokens[k]!;
    k++;
    if (
      VALUE_TAKING_GLOBAL_OPTIONS.has(flag) &&
      k < tokens.length &&
      !tokens[k]!.startsWith('-')
    ) {
      k++;
    }
  }
  return k;
}

export interface ScanState {
  openQuote: '"' | "'" | null;
  heredoc: string | null;
}

export function newScanState(): ScanState {
  return { openQuote: null, heredoc: null };
}

const BLANK = '_';

/**
 * Keeps `$( )`; state spans lines. Filler is `_`, not space, so a quoted option value stays one
 * token.
 */
export function blankQuotedSpans(line: string, state: ScanState = newScanState()): string {
  if (state.heredoc !== null) {
    if (line.trim() === state.heredoc) state.heredoc = null;
    return BLANK.repeat(line.length);
  }

  let out = '';
  let i = 0;

  if (state.openQuote !== null) {
    const quote = state.openQuote;
    while (i < line.length && line[i] !== quote) {
      out += BLANK;
      i++;
    }
    if (i < line.length) {
      out += line[i]!;
      i++;
      state.openQuote = null;
    } else {
      return out;
    }
  }

  while (i < line.length) {
    const ch = line[i]!;

    if (ch === '<' && line[i + 1] === '<') {
      const m = /^<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line.slice(i));
      if (m) {
        state.heredoc = m[2]!;
        out += line.slice(i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }

    if (ch !== '"' && ch !== "'") {
      out += ch;
      i++;
      continue;
    }

    const quote = ch;
    out += ch;
    i++;
    while (i < line.length && line[i] !== quote) {
      if (quote === '"' && line[i] === '\\' && i + 1 < line.length) {
        out += BLANK + BLANK;
        i += 2;
        continue;
      }
      if (quote === '"' && line[i] === '$' && line[i + 1] === '(') {
        let depth = 0;
        let inner: '"' | "'" | null = null;
        while (i < line.length) {
          const c = line[i]!;
          if (inner !== null) {
            if (c === inner) inner = null;
          } else if (c === '"' || c === "'") {
            inner = c;
          } else if (c === '(') {
            depth++;
          } else if (c === ')') {
            depth--;
            if (depth === 0) {
              out += c;
              i++;
              break;
            }
          }
          out += c;
          i++;
        }
        continue;
      }
      out += BLANK;
      i++;
    }
    if (i < line.length) {
      out += line[i]!;
      i++;
    } else {
      state.openQuote = quote;
    }
  }
  return out;
}

/** Not anchored at command start: gone-probe helpers take `aws ...` as arguments. */
export function extractAwsInvocations(content: string): AwsInvocation[] {
  const joined = joinContinuedLines(content);
  const invocations: AwsInvocation[] = [];
  const awsNames = awsForwarderNames(content);
  const scan = newScanState();

  for (let i = 0; i < joined.length; i++) {
    const { text, line } = joined[i]!;

    const insideNonCode = scan.openQuote !== null || scan.heredoc !== null;
    const stripped = insideNonCode ? text : stripTrailingComment(text);
    const blanked = blankQuotedSpans(stripped, scan);
    if (insideNonCode) continue;

    // For a marker on the invocation's own line, read only the stripped comment; the raw line
    // would also honor one inside a string.
    const ownComment = text.slice(stripped.length);
    const prevText = joined[i - 1]?.text ?? '';
    const prevIsCommentLine = prevText.trimStart().startsWith('#');
    const allowed =
      ownComment.includes(ALLOW_MARKER) ||
      (prevIsCommentLine && prevText.includes(ALLOW_MARKER));

    for (const segment of splitShellCommands(blanked)) {
      const tokens = segment.split(TOKEN_SEPARATOR).filter(Boolean);
      for (let t = 0; t < tokens.length - 2; t++) {
        if (!awsNames.has(tokens[t]!)) continue;

        const serviceIdx = skipOptions(tokens, t + 1);
        const service = tokens[serviceIdx];
        const verb = tokens[skipOptions(tokens, serviceIdx + 1)];

        if (service === undefined || verb === undefined) continue;
        if (!NAME.test(service) || !NAME.test(verb)) continue;
        invocations.push({ line, service, verb, raw: segment.trim(), allowed });
      }
    }
  }

  return invocations;
}

const FUNCTION_BODY = /^[ \t]*(?:function[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(\)[ \t]*\{([^}]*)\}/gm;
const FORWARDS_AWS = /(^|[\s;&|(])aws[ \t]+"\$@"/;

export function awsForwarderNames(content: string): Set<string> {
  const names = new Set(['aws']);
  for (const m of content.matchAll(FUNCTION_BODY)) {
    if (FORWARDS_AWS.test(m[2]!)) names.add(m[1]!);
  }
  return names;
}

export interface AwsCommandViolation {
  fixture: string;
  line: number;
  service: string;
  verb: string;
  raw: string;
}

export interface RemovedCommands {
  removed: Map<string, ReadonlySet<string>>;
  awsCliVersion: string;
}

export function parseRemovedCommandsContent(jsonStr: string): RemovedCommands {
  const removed = new Map<string, ReadonlySet<string>>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return { removed, awsCliVersion: 'unknown' };
  }
  if (parsed === null || typeof parsed !== 'object') return { removed, awsCliVersion: 'unknown' };
  const obj = parsed as Record<string, unknown>;
  const table = obj['removed'];
  if (table !== null && typeof table === 'object' && !Array.isArray(table)) {
    for (const [service, verbs] of Object.entries(table as Record<string, unknown>)) {
      if (!Array.isArray(verbs)) continue;
      removed.set(service, new Set(verbs.filter((v): v is string => typeof v === 'string')));
    }
  }
  return {
    removed,
    awsCliVersion: typeof obj['$awsCliVersion'] === 'string' ? obj['$awsCliVersion'] : 'unknown',
  };
}

export function loadRemovedCommands(
  fixturePath = join(import.meta.dirname, '../tests/fixtures/aws-cli-removed-commands.json')
): RemovedCommands {
  return parseRemovedCommandsContent(readFileSync(fixturePath, 'utf8'));
}

export function lintScriptAwsCommands(
  fixture: string,
  content: string,
  table: RemovedCommands
): AwsCommandViolation[] {
  const violations: AwsCommandViolation[] = [];
  for (const inv of extractAwsInvocations(content)) {
    if (inv.allowed) continue;
    if (!table.removed.get(inv.service)?.has(inv.verb)) continue;
    violations.push({
      fixture,
      line: inv.line,
      service: inv.service,
      verb: inv.verb,
      raw: inv.raw,
    });
  }
  return violations;
}

export function readFixtureScripts(integRoot: string): { fixture: string; content: string }[] {
  const entries = readdirSync(integRoot, { withFileTypes: true });
  const fixtures = entries
    .filter((e) => e.isDirectory() && existsSync(join(integRoot, e.name, 'verify.sh')))
    .map((e) => ({
      fixture: e.name,
      content: readFileSync(join(integRoot, e.name, 'verify.sh'), 'utf8'),
    }));
  const shared = entries
    .filter((e) => e.isFile() && e.name.endsWith('.sh'))
    .map((e) => ({
      fixture: e.name,
      content: readFileSync(join(integRoot, e.name), 'utf8'),
    }));
  return [...fixtures, ...shared];
}

export function lintFixtureTreeAwsCommands(
  integRoot: string,
  table: RemovedCommands
): AwsCommandViolation[] {
  return readFixtureScripts(integRoot).flatMap(({ fixture, content }) =>
    lintScriptAwsCommands(fixture, content, table)
  );
}

function violationPath(fixture: string): string {
  return fixture.endsWith('.sh')
    ? `tests/integration/${fixture}`
    : `tests/integration/${fixture}/verify.sh`;
}

export function formatAwsCommandViolation(v: AwsCommandViolation): string {
  return [
    `${violationPath(v.fixture)}:${v.line}`,
    `  \`aws ${v.service} ${v.verb}\` is NOT an AWS CLI command — it is on the CLI's removal list`,
    `  (awscli/customizations/removals.py), even though the ${v.service} API operation exists and`,
    `  every AWS SDK exposes it. The CLI answers "Found invalid choice"; on a machine with`,
    `  cli_auto_prompt enabled it instead prints "Warning: Input is not a terminal (fd=0)" and dies`,
    `  with "[Errno 22] Invalid argument" — or hangs.`,
    // Names no package on purpose: the CLI service is not always the SDK suffix (`s3api` is
    // client-s3).
    `  Fix: call the operation through the matching @aws-sdk/client-* package from a`,
    `  \`node --input-type=module -e\` one-liner run from REPO_ROOT (the repo already depends on the`,
    `  clients cdkd uses, so no install is needed). See list_instance_groups_json in`,
    `  tests/integration/emr-instance-configs/verify.sh for the reference shape, including the`,
    `  \`|| return 1\` and the Marker pagination loop.`,
    `  Escape hatch (only if you have PROVEN the call works): # ${ALLOW_MARKER} <reason>`,
    `    ${v.raw}`,
  ].join('\n');
}
