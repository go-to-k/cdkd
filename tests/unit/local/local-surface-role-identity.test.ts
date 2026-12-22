import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vite-plus/test';

import {
  CLIENT_CONSTRUCTION,
  clientSiteKind,
  constructionStatement,
  CREDENTIAL_OVERRIDE,
  EXTRA_SURFACE_FILES,
  hasAnnotationAbove,
  isAnnotationCommentLine,
  isClientChannelLine,
  isCommentLine,
  isInSurface,
  stripComments,
  surfaceFiles,
  type ClientSiteKind,
} from './_local-surface-scope.js';

const ANNOTATION = 'cdkd-local-role-identity:';

type SiteKind = ClientSiteKind | 'bareClient' | 'credentialOverride';
type ConstructionKind = 'covered' | 'bareClient' | 'credentialOverride';

interface Site {
  file: string;
  line: number;
  text: string;
  kind: SiteKind;
  optsOut: boolean;
  annotated: boolean;
}

function constructionAt(
  lines: string[],
  index: number
): { kind: ConstructionKind; span: number } | undefined {
  const code = stripComments(lines[index] ?? '');
  if (isCommentLine(lines[index] ?? '') || !CLIENT_CONSTRUCTION.test(code)) return undefined;
  const statement = constructionStatement(lines, index);
  if (statement === undefined) return { kind: 'bareClient', span: 1 };
  const span = statement.split('\n').length;
  if (
    CREDENTIAL_OVERRIDE.test(statement) ||
    OPAQUE_SPREAD.test(statement) ||
    OPAQUE_KEYS.test(statement) ||
    hasOpaqueParenSpread(statement)
  ) {
    return { kind: 'credentialOverride', span };
  }
  if (clientSiteKind(statement) !== undefined) return { kind: 'covered', span };
  return { kind: 'bareClient', span };
}

const OPAQUE_SPREAD =
  /\.\.\.\s*(?!(?:awsClientDefaults|ambientClientDefaults|clientDefaultsFor)\s*\()[A-Za-z_$]/;

const OPAQUE_KEYS = /\bObject\s*\.\s*assign\s*\(|[{,]\s*\[[^\]]+\]\s*:/;

function hasOpaqueParenSpread(statement: string): boolean {
  for (const m of statement.matchAll(/\.\.\.\s*\(/g)) {
    let depth = 0;
    let content: string | undefined;
    for (let i = (m.index ?? 0) + m[0].length - 1; i < statement.length; i++) {
      const ch = statement[i];
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) {
        content = statement.slice((m.index ?? 0) + m[0].length, i);
        break;
      }
    }
    if (content === undefined) return true;
    let blanked = content;
    for (let prev = ''; prev !== blanked; ) {
      prev = blanked;
      blanked = blanked.replace(/\{[^{}]*\}/g, '{}');
    }
    const inline =
      /&&\s*\{\}\s*$/.test(blanked) || /\?\s*\{\}\s*:\s*\{\}\s*$/.test(blanked);
    if (!inline) return true;
  }
  return false;
}

function constructionAnnotated(lines: string[], index: number, span: number): boolean {
  if (hasAnnotationAbove(lines, index, ANNOTATION)) return true;
  for (let i = index + 1; i < index + span && i < lines.length; i++) {
    if (isAnnotationCommentLine(lines[i] ?? '', ANNOTATION)) return true;
  }
  return false;
}

function helperCallText(lines: string[], index: number): string {
  const first = stripComments(lines[index] ?? '');
  const start = first.indexOf('awsClientDefaults(');
  if (start === -1) return first;
  let text = '';
  let depth = 0;
  for (let i = index; i < lines.length && i < index + 10; i++) {
    const code = i === index ? first.slice(start) : stripComments(lines[i] ?? '');
    for (const ch of code) {
      text += ch;
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) return text;
    }
    text += '\n';
  }
  return text;
}

type SiteVerdict = Pick<Site, 'kind' | 'optsOut' | 'annotated'>;

function classifyLine(lines: string[], index: number): { site?: SiteVerdict; covered: boolean } {
  // `stripComments` leaves JSDoc ` * ` continuation lines intact, so skip whole-comment lines
  // first.
  if (isCommentLine(lines[index] ?? '')) return { covered: false };
  const code = stripComments(lines[index] ?? '');
  const construction = constructionAt(lines, index);
  if (construction !== undefined && construction.kind !== 'covered') {
    // A construction site outranks a helper on the same line: the explicit credentials override
    // the helper's opt-out.
    return {
      site: {
        kind: construction.kind,
        optsOut: false,
        annotated: constructionAnnotated(lines, index, construction.span),
      },
      covered: false,
    };
  }
  const covered = construction?.kind === 'covered';
  const kind = clientSiteKind(code);
  if (kind === undefined) return { covered };
  const site: SiteVerdict = {
    kind,
    optsOut: kind === 'awsClientDefaults' && helperCallText(lines, index).includes('ignoreAssumedRole: true'),
    annotated: hasAnnotationAbove(lines, index, ANNOTATION),
  };
  return { site, covered };
}

function collectSites(): { sites: Site[]; coveredConstructions: number } {
  const sites: Site[] = [];
  let coveredConstructions = 0;
  for (const file of surfaceFiles()) {
    if (!isInSurface(file)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((text, i) => {
      const { site, covered } = classifyLine(lines, i);
      if (covered) coveredConstructions++;
      if (site !== undefined) sites.push({ file, line: i + 1, text: text.trim(), ...site });
    });
  }
  return { sites, coveredConstructions };
}

describe('every AWS client on the `cdkd local` surface declares whose identity it uses', () => {
  const { sites, coveredConstructions } = collectSites();

  it('sees the population it claims to guard', () => {
    expect(
      sites.filter((s) => s.kind === 'credentialOverride').length,
      '`credentialOverride` sites'
    ).toBeGreaterThanOrEqual(1);
    expect(coveredConstructions, 'direct client constructions spreading a helper').toBeGreaterThanOrEqual(
      18
    );
    expect(sites.length).toBeGreaterThanOrEqual(18);
    expect(new Set(sites.map((s) => s.file)).size).toBeGreaterThanOrEqual(5);
    expect(sites.filter((s) => s.kind === 'awsClientDefaults').length).toBeGreaterThanOrEqual(15);
    expect(sites.filter((s) => s.kind === 'AwsClients').length).toBeGreaterThanOrEqual(3);
    expect(sites.filter((s) => s.kind === 'ambientClientDefaults').length).toBeGreaterThanOrEqual(
      3
    );
  });

  it('has every site either opting out or saying why it keeps the role', () => {
    const undecided = sites
      .filter((s) => !s.optsOut && !s.annotated)
      .map((s) => `${s.file}:${s.line}  ${s.text}`);

    expect(
      undecided,
      'A client here inherits a `--role-arn` assumed for cdkd\'s own calls unless it says ' +
        'otherwise. If what it resolves reaches the user\'s emulated code — credentials, a ' +
        'role it assumes for the container, secret values — pass ' +
        '`awsClientDefaults({ ignoreAssumedRole: true })`. An account id substituted into ' +
        'the emulated environment follows where the stack was read (issue #5001): under ' +
        '`--from-cfn-stack` it opts out, under `--from-state` / no source it is the DEPLOY ' +
        'account, runs as the role and takes the comment. If it is genuinely cdkd calling AWS as itself, write a ' +
        '`cdkd-local-role-identity: <reason>` comment above it. A `new AwsClients({...})` ' +
        'bag has no opt-out to pass and therefore takes the comment. A `new <Name>Client(...)` ' +
        'spreading no helper runs on the SDK default chain — the role, under `--role-arn` — so ' +
        'spread `awsClientDefaults({ ignoreAssumedRole: true })` into it or write the comment. ' +
        'A construction that picks its own `credentials` overrides any helper, so it takes the ' +
        'comment (above the construction or inside its braces).'
    ).toEqual([]);
  });

  it('carries BOTH verdicts, each with its own floor, so neither arm is vacuous', () => {
    expect(sites.filter((s) => s.optsOut).length, 'sites opting out').toBeGreaterThanOrEqual(10);
    expect(
      sites.filter((s) => s.annotated && !s.optsOut).length,
      'sites carrying an annotation instead'
    ).toBeGreaterThanOrEqual(6);
  });

  it('classifies each spelling of each site shape, and none inside a comment', () => {
    expect(clientSiteKind('  ...awsClientDefaults({ ignoreAssumedRole: true }),')).toBe(
      'awsClientDefaults'
    );
    expect(clientSiteKind('  const c = new AwsClients({ region });')).toBe('AwsClients');
    expect(clientSiteKind('  ...ambientClientDefaults(),')).toBe('ambientClientDefaults');
    expect(clientSiteKind('  ...clientDefaultsFor(credentialConfig),')).toBe(
      'ambientClientDefaults'
    );
    expect(clientSiteKind(stripComments('  x(); // ...ambientClientDefaults(),'))).toBeUndefined();
  });

  it('classifies a direct client construction by whether it spreads a helper (#5866)', () => {
    const at = (lines: string[]) => {
      const { site, covered } = classifyLine(lines, 0);
      return covered ? 'covered' : site?.kind;
    };
    expect(at(['  const sts = new STSClient({ region });'])).toBe('bareClient');
    expect(at(['  const sts = new sts.STSClient({ region });'])).toBe('bareClient');
    expect(at(['  const sts = new STSClient();'])).toBe('bareClient');
    expect(at(['  const ecr = new ECRClient({', '    region,', '  });'])).toBe('bareClient');
    expect(
      at([
        '  const sts = new STSClient({',
        '    // a comment naming nothing',
        '    ...awsClientDefaults({ ignoreAssumedRole: true }),',
        '  });',
      ])
    ).toBe('covered');
    expect(at(['  new ECRClient({ ...clientDefaultsFor(c), region })'])).toBe('covered');
    expect(at(['  new ECRClient({ ...ambientClientDefaults() })'])).toBe('covered');
    expect(
      at(['  const sts = new STSClient({ region });', '  const x = awsClientDefaults();'])
    ).toBe('bareClient');
    expect(at(['  new STSClient({ region }); // ...awsClientDefaults()'])).toBe('bareClient');
    expect(at(['  new STSClient({', ...Array.from({ length: 70 }, () => '    a,')])).toBe(
      'bareClient'
    );
    expect(at(['  const c = new AwsClients({ region });'])).toBe('AwsClients');
    expect(at(['  let sts: InstanceType<typeof STSClient>;'])).toBeUndefined();
    expect(at(['  // new STSClient({ region })'])).toBeUndefined();

    expect(classifyLine(['  new STSClient({ region });'], 0).site?.annotated).toBe(false);
    expect(
      classifyLine(['  // cdkd-local-role-identity: cdkd itself', '  new STSClient({ region });'], 1)
        .site?.annotated
    ).toBe(true);

    expect(isClientChannelLine('  const sts = new STSClient({ region });')).toBe(true);
    expect(isClientChannelLine('  const x = 1;')).toBe(false);
  });

  it('makes a construction that picks its own credentials a site, helper or not (#5866)', () => {
    const override = [
      '  const sts = new STSClient({',
      '    ...awsClientDefaults({ ignoreAssumedRole: true }),',
      '    credentials: fromEnv(),',
      '  });',
    ];
    const first = classifyLine(override, 0);
    expect(first.covered).toBe(false);
    expect(first.site).toEqual({ kind: 'credentialOverride', optsOut: false, annotated: false });
    const decided = [override[0]!, '    // cdkd-local-role-identity: why', ...override.slice(1)];
    expect(classifyLine(decided, 0).site?.annotated).toBe(true);
    for (const statement of [
      '  new ECRClient({ ...clientDefaultsFor(c), credentials });',
      '  new ECRClient({ ...clientDefaultsFor(c), ...(assumed && { credentials: assumed }) });',
      '  new STSClient({ credentials: fromNodeProviderChain() });',
      '  new STSClient({ credentialDefaultProvider: defaultProvider() });',
      '  new STSClient({ ...awsClientDefaults({ ignoreAssumedRole: true }), ...credOpts });',
      '  new STSClient({ ...awsClientDefaults(), ...this.config });',
      '  new STSClient({ ...awsClientDefaults(), ...makeOptions() });',
      '  new STSClient({ ...awsClientDefaults(), ...(useRole ? roleOpts : {}) });',
      '  new STSClient({ ...awsClientDefaults(), ...(cond && opts) });',
      '  new STSClient(Object.assign({ ...awsClientDefaults() }, extra));',
      '  new STSClient({ ...awsClientDefaults(), [credKey]: v });',
    ]) {
      expect(classifyLine([statement], 0).site?.kind, statement).toBe('credentialOverride');
    }
    for (const statement of [
      '  new STSClient({ ...awsClientDefaults(), ...(x ? { region } : {}) });',
      '  new STSClient({ ...awsClientDefaults(), ...(r && { region: canon(r) }) });',
      '  new STSClient({ ...awsClientDefaults(), ...(region && { region }) });',
      '  new STSClient({ ...clientDefaultsFor(c), ...{ region } });',
      '  new STSClient({ ...awsClientDefaults(), region: useA ? regions[0] : r });',
    ]) {
      expect(classifyLine([statement], 0).covered, statement).toBe(true);
    }
    expect(CREDENTIAL_OVERRIDE.test('...clientDefaultsFor(credentialConfig)')).toBe(false);
  });

  it('refuses a trailing comment as a verdict, and an empty reason as an annotation', () => {
    expect(stripComments('...awsClientDefaults(), // ignoreAssumedRole: true not needed')).not.toContain(
      'ignoreAssumedRole: true'
    );
    expect(stripComments('...awsClientDefaults({ ignoreAssumedRole: true }),')).toContain(
      'ignoreAssumedRole: true'
    );
    expect(isAnnotationCommentLine('  // cdkd-local-role-identity:', ANNOTATION)).toBe(false);
    expect(
      isAnnotationCommentLine("  const tag = 'cdkd-local-role-identity: x';", ANNOTATION)
    ).toBe(false);
    expect(
      isAnnotationCommentLine(
        '  // cdkd-local-role-identity: cdkd calls AWS as itself here',
        ANNOTATION
      )
    ).toBe(true);
  });

  it('accepts an annotation the old 4-line window would have dropped, and stops at a statement', () => {
    const decidedAcrossALongAnnotation = [
      '  // cdkd-local-role-identity: cdkd calls AWS as itself here, for its own',
      '  // bookkeeping, and nothing it resolves becomes an identity the emulated',
      '  // workload can act as. The reason runs long on purpose.',
      '  //',
      '  // A second paragraph, further from the site than any fixed window ran.',
      '  const clients = new AwsClients({',
    ];
    expect(
      hasAnnotationAbove(decidedAcrossALongAnnotation, 5, ANNOTATION),
      'an annotation five lines up must still govern its site'
    ).toBe(true);

    const separatedByAStatement = [
      '  // cdkd-local-role-identity: this reason belongs to the client below it',
      '  const first = new AwsClients({ region });',
      '  const second = new AwsClients({ region });',
    ];
    expect(
      hasAnnotationAbove(separatedByAStatement, 2, ANNOTATION),
      "a second client must not inherit the first's reason"
    ).toBe(false);
  });

  it('keeps a nested `src/cli/commands/local/**` file and the emulator shim in scope', () => {
    expect(isInSurface('src/cli/commands/local/foo.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/local-start-api/command.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/local-start-api/nested/deep.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/local-invoke.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/ecs-service-emulator.ts')).toBe(true);
    expect(isInSurface('src/local/nested/deep/thing.ts')).toBe(true);
    expect(isInSurface('src\\local\\nested\\thing.ts')).toBe(true);
    expect(isInSurface('src/cli/commands/deploy.ts')).toBe(false);
    expect(isInSurface('src/cli/commands/localish.ts')).toBe(false);
    expect(isInSurface('src/local/notes.md')).toBe(false);
  });

  it('presents an EXTRA_SURFACE_FILES entry to the predicate even from outside a ROOT', () => {
    expect(surfaceFiles()).toContain('src/cli/commands/ecs-service-emulator.ts');
    for (const extra of EXTRA_SURFACE_FILES) {
      expect(isInSurface(extra), `${extra} must be in surface`).toBe(true);
    }
  });
});
