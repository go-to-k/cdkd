import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import {
  foldRegionOption,
  namedCliRegion,
  rawCliRegion,
} from '../../../src/cli/region-options.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const COMMANDS_DIR = join(REPO_ROOT, 'src', 'cli', 'commands');

const commandFamily = (file: string): string[] => {
  const dir = join(COMMANDS_DIR, file.replace(/\.ts$/, ''));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [join(COMMANDS_DIR, file)];
  return [
    join(COMMANDS_DIR, file),
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => join(dir, name)),
  ];
};

const firstAwsCall = (file: string): string =>
  file.startsWith('local-') ? 'await activateLocalAwsAndRoleArn(' : 'await applyRoleArnIfSet(';

const commandSource = (file: string): string =>
  commandFamily(file)
    .map((f) => readFileSync(f, 'utf8'))
    .join('\n');

const definesCommand = (file: string): boolean =>
  /export function create\w*Command\s*\(/.test(readFileSync(join(COMMANDS_DIR, file), 'utf8'));

describe('a split command is read with its directory', () => {
  const splitModules = readdirSync(COMMANDS_DIR)
    .filter((f) => f.endsWith('.ts'))
    .filter((f) => commandFamily(f).length > 1);
  const families = splitModules.filter(definesCommand);
  const helpers = splitModules.filter((f) => !definesCommand(f));

  it('finds the split commands — floor, so a derivation that matched nothing cannot pass', () => {
    expect(families).toEqual(
      expect.arrayContaining(['drift.ts', 'export.ts', 'gc.ts', 'import.ts', 'local-start-api.ts', 'state.ts'])
    );
  });

  it('finds the split helper modules — floor, so the factory predicate is load-bearing', () => {
    expect(helpers).toEqual(expect.arrayContaining(['diff-recursive.ts']));
  });

  it.each(helpers)('%s: a split module with no command factory resolves no region of its own', (file) => {
    const source = stripComments(commandSource(file));
    expect(source).not.toContain('foldRegionOption(');
    expect(source).not.toContain('applyRoleArnIfSet(');
  });

  const FOLDS_PER_READ: Record<string, string> = { 'gc.ts': 'namedCliRegion(options.region)' };

  const HANDS_OFF_TO_SETUP: Record<string, string> = {
    'rollback.ts': 'await setupStateBackend(options)',
  };

  it.each(families)('%s: the family read holds its fold and its first AWS call', (file) => {
    const source = commandSource(file);
    const handOff = HANDS_OFF_TO_SETUP[file];
    if (handOff !== undefined) {
      expect(source).toContain(handOff);
      expect(stripComments(source)).not.toContain(firstAwsCall(file));
      return;
    }
    expect(source).toContain(FOLDS_PER_READ[file] ?? 'foldRegionOption(options)');
    expect(source).toContain(firstAwsCall(file));
  });
});

describe('foldRegionOption', () => {
  const saved = { region: process.env['AWS_REGION'], def: process.env['AWS_DEFAULT_REGION'] };
  beforeEach(() => {
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
  });
  afterEach(() => {
    if (saved.region === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = saved.region;
    if (saved.def === undefined) delete process.env['AWS_DEFAULT_REGION'];
    else process.env['AWS_DEFAULT_REGION'] = saved.def;
  });

  it('folds the --region flag in place', () => {
    const options = { region: 'US-EAST-1' };
    foldRegionOption(options);
    expect(options.region).toBe('us-east-1');
  });

  it('folds BOTH env vars — the half the SDK reads directly', () => {
    process.env['AWS_REGION'] = 'US-EAST-1';
    process.env['AWS_DEFAULT_REGION'] = 'US-EAST-1';
    foldRegionOption({});
    expect(process.env['AWS_REGION']).toBe('us-east-1');
    expect(process.env['AWS_DEFAULT_REGION']).toBe('us-east-1');
  });

  it('leaves canonical input byte-identical, and an absent flag absent', () => {
    process.env['AWS_REGION'] = 'ap-northeast-1';
    const options: { region?: string } = {};
    foldRegionOption(options);
    expect(options.region).toBeUndefined();
    expect(process.env['AWS_REGION']).toBe('ap-northeast-1');
  });

  it('does not invent an env var that was never set', () => {
    foldRegionOption({ region: 'US-WEST-2' });
    expect('AWS_REGION' in process.env).toBe(false);
    expect('AWS_DEFAULT_REGION' in process.env).toBe(false);
  });
});

describe('namedCliRegion', () => {
  const saved = process.env['AWS_REGION'];
  beforeEach(() => delete process.env['AWS_REGION']);
  afterEach(() => {
    if (saved === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = saved;
  });

  it('returns undefined when the user named NO region — distinct from any region', () => {
    expect(namedCliRegion(undefined)).toBeUndefined();
  });

  it('prefers the flag over the env var, and folds it', () => {
    process.env['AWS_REGION'] = 'eu-west-1';
    expect(namedCliRegion('US-EAST-1')).toBe('us-east-1');
  });

  it('folds the env var when no flag was given', () => {
    process.env['AWS_REGION'] = 'US-EAST-1';
    expect(namedCliRegion(undefined)).toBe('us-east-1');
  });

  it('treats an empty flag as unnamed rather than as a region', () => {
    expect(namedCliRegion('')).toBeUndefined();
  });
});

describe('rawCliRegion', () => {
  const saved = process.env['AWS_REGION'];
  beforeEach(() => delete process.env['AWS_REGION']);
  afterEach(() => {
    if (saved === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = saved;
  });

  it('preserves the exact spelling — the bootstrap marker probe needs it', () => {
    expect(rawCliRegion('US-EAST-1')).toBe('US-EAST-1');
    process.env['AWS_REGION'] = 'US-EAST-1';
    expect(rawCliRegion(undefined)).toBe('US-EAST-1');
  });

  it('must be read BEFORE foldRegionOption, which is why the order is fenced here', () => {
    process.env['AWS_REGION'] = 'US-EAST-1';
    const before = rawCliRegion(undefined);
    foldRegionOption({});
    const after = rawCliRegion(undefined);
    expect(before).toBe('US-EAST-1');
    expect(after).toBe('us-east-1');
  });
});

describe('no CLI command resolves a region without folding it', () => {
  const SHAPE =
    /\b(?:options|opts|args)\.region\s*(?:\|\||\?\?)\s*(?:process\.env(?:\['AWS_REGION'\]|\.AWS_REGION)|namedEnvAwsRegion\(\))/g;

  /**
   * Must preserve length and newlines (offsets index the source) and scan the whole text, not line
   * by line.
   */
  const stripNonCode = (source: string, alsoStringContents: boolean): string => {
    const out = source.split('');
    let i = 0;
    const blank = (from: number, to: number): void => {
      for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
    };
    while (i < source.length) {
      const two = source.slice(i, i + 2);
      if (two === '//') {
        const end = source.indexOf('\n', i);
        const stop = end === -1 ? source.length : end;
        blank(i, stop);
        i = stop;
      } else if (two === '/*') {
        const end = source.indexOf('*/', i + 2);
        const stop = end === -1 ? source.length : end + 2;
        blank(i, stop);
        i = stop;
      } else if (source[i] === "'" || source[i] === '"' || source[i] === '`') {
        const quote = source[i]!;
        let k = i + 1;
        while (k < source.length && source[k] !== quote) k += source[k] === '\\' ? 2 : 1;
        if (alsoStringContents) blank(i + 1, k);
        i = k + 1;
      } else {
        i++;
      }
    }
    return out.join('');
  };

  interface Scan {
    violations: string[];
    matches: number;
    helperMatches: number;
    exemptByCanonicalize: number;
    exemptByRaw: number;
  }

  const scan = (source: string): Scan => {
    // Match with string contents intact (the shape contains one); walk back with them blanked so
    // `';'` is no boundary.
    const forMatching = stripNonCode(source, false);
    const forWalkBack = stripNonCode(source, true);
    const result: Scan = {
      violations: [],
      matches: 0,
      helperMatches: 0,
      exemptByCanonicalize: 0,
      exemptByRaw: 0,
    };
    for (const match of forMatching.matchAll(SHAPE)) {
      const at = match.index;
      result.matches++;
      if (match[0].includes('namedEnvAwsRegion')) result.helperMatches++;
      const start = Math.max(
        forWalkBack.lastIndexOf(';', at),
        forWalkBack.lastIndexOf('{', at),
        forWalkBack.lastIndexOf('}', at)
      );
      const statement = forWalkBack.slice(start + 1, at);
      if (statement.includes('canonicalizeRegion(')) {
        result.exemptByCanonicalize++;
        continue;
      }
      if (/\braw[A-Za-z]*\s*(?::[^=]*)?=/.test(statement)) {
        result.exemptByRaw++;
        continue;
      }
      const line = forMatching.slice(0, at).split('\n').length;
      result.violations.push(`${line}: ${source.split('\n')[line - 1]!.trim()}`);
    }
    return result;
  };

  const files = readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.ts'));
  const sources = new Map(files.map((f) => [f, commandSource(f)]));
  const totals = [...sources.values()].reduce(
    (acc, src) => {
      const r = scan(src);
      return {
        matches: acc.matches + r.matches,
        helper: acc.helper + r.helperMatches,
        canon: acc.canon + r.exemptByCanonicalize,
        raw: acc.raw + r.exemptByRaw,
      };
    },
    { matches: 0, helper: 0, canon: 0, raw: 0 }
  );

  it('still SEES its input - floors on what the scanner consumes', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(totals.matches).toBeGreaterThanOrEqual(3);
    expect(totals.matches - totals.helper).toBeGreaterThanOrEqual(1);
    expect(totals.helper).toBeGreaterThanOrEqual(3);
    expect(totals.canon).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ["  const region = options.region || process.env['AWS_REGION'] || 'us-east-1';", 1],
    ["  const region = options.region ?? process.env['AWS_REGION'] ?? 'us-east-1';", 1],
    ['  const region = options.region ?? process.env.AWS_REGION ?? undefined;', 1],
    ['  const region = options.region ?? namedEnvAwsRegion() ?? stackRegion;', 1],
    ['  const region = canonicalizeRegion(options.region ?? namedEnvAwsRegion());', 0],
    [
      "  const clientRegion = canonicalizeRegion(options.region || process.env['AWS_REGION']);",
      0,
    ],
    ["  const rawRegion = options.region || process.env['AWS_REGION'] || 'us-east-1';", 0],
    [
      "  // canonicalizeRegion( is named here, and so is rawRegion =\n  const region = options.region || process.env['AWS_REGION'] || 'us-east-1';",
      1,
    ],
    [
      "  const r = canonicalizeRegion(options.region || process.env['AWS_REGION']) ?? sep(';');",
      0,
    ],
  ])('discriminates the pre-fix shape from its exempt look-alikes (%#)', (source, expected) => {
    expect(scan(source as string).violations).toHaveLength(expected as number);
  });

  it.each(files)('%s folds every region it resolves', (file) => {
    const found = scan(sources.get(file)!).violations;
    expect(found, `${file} has unfolded region resolutions:\n${found.join('\n')}`).toEqual([]);
  });
});

const stripComments = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');

describe('every handler that accepts --region folds it', () => {
  const files = readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.ts'));
  const sources = new Map(files.map((f) => [f, commandSource(f)]));

  const regionTaking = files.filter((f) => {
    const code = stripComments(sources.get(f)!);
    return code.includes('regionOption') || code.includes("'--region");
  });

  it('finds the handlers — floor, so an empty list cannot pass as full coverage', () => {
    expect(regionTaking.length).toBeGreaterThanOrEqual(20);
  });

  it.each(regionTaking)('%s leaves no unfolded read of its region flag', (file) => {
    const code = stripComments(sources.get(file)!);

    if (/\bfoldRegionOption\(options\)/.test(code)) return;
    if (/\b(?:options|opts|args)\.region\s*=\s*canonicalizeRegion\(/.test(code)) return;

    const WRAPPERS = ['canonicalizeRegion(', 'namedCliRegion(', 'rawCliRegion('];
    const unwrapped: string[] = [];
    for (const m of code.matchAll(/\b(?:options|opts|args)\.region\b/g)) {
      const before = code.slice(Math.max(0, m.index - 40), m.index);
      if (WRAPPERS.some((w) => before.includes(w))) continue;
      unwrapped.push(`${code.slice(0, m.index).split('\n').length}: ${m[0]}`);
    }
    expect(
      unwrapped,
      `${file} accepts --region but reads it unfolded at:\n${unwrapped.join('\n')}`
    ).toEqual([]);
  });

  it.each([
    ['events.ts', 2],
    ['state.ts', 2],
  ])('%s folds once per handler (%i)', (file, expected) => {
    const code = stripComments(sources.get(file as string)!);
    expect([...code.matchAll(/\bfoldRegionOption\(options\)/g)]).toHaveLength(expected as number);
  });
});

/**
 * `rawCliRegion` must precede the fold, which overwrites AWS_REGION; check every occurrence, not
 * just `indexOf`.
 */
describe('the raw capture, the fold and the first AWS call stay in order', () => {
  const offsets = (source: string, needle: string): number[] => {
    const out: number[] = [];
    for (let i = source.indexOf(needle); i !== -1; i = source.indexOf(needle, i + 1)) out.push(i);
    return out;
  };

  it.each(['deploy/command.ts', 'publish-assets.ts', 'bootstrap.ts'])(
    '%s captures the raw spelling before folding',
    (file) => {
      const source = readFileSync(join(COMMANDS_DIR, file), 'utf8');
      const raws = offsets(source, 'rawCliRegion(options.region)');
      const folds = offsets(source, 'foldRegionOption(options)');
      expect(raws.length, 'no raw capture found - anchor drifted?').toBeGreaterThan(0);
      expect(folds).toHaveLength(1);
      for (const at of raws) expect(at).toBeLessThan(folds[0]!);
    }
  );

  it.each(readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.ts')))(
    '%s folds before every AWS call it makes',
    (file) => {
      if (!commandSource(file).includes('foldRegionOption(options)')) return;
      // Check per file: the listing order of family files is not their run order.
      for (const member of commandFamily(file)) {
        const source = stripComments(readFileSync(member, 'utf8'));
        const name = member.slice(COMMANDS_DIR.length + 1);
        const folds = offsets(source, 'foldRegionOption(options)');
        const roleArns = offsets(source, firstAwsCall(file));
        for (const [i, at] of roleArns.entries()) {
          expect(
            folds.filter((f) => f < at).length,
            `${name}: ${firstAwsCall(file)} #${i + 1} has no fold above it in the same file`
          ).toBeGreaterThanOrEqual(i + 1);
        }
      }
    }
  );
});

describe('every `cdkd local *` command folds the region it forwards (#2522)', () => {
  const localFiles = readdirSync(COMMANDS_DIR).filter(
    (f) => f.startsWith('local-') && f.endsWith('.ts')
  );
  const commandFiles = localFiles.filter((f) =>
    /export function createLocal\w*Command\s*\(/.test(readFileSync(join(COMMANDS_DIR, f), 'utf8'))
  );

  it('finds every local command factory — floor, so an empty population cannot pass', () => {
    expect(commandFiles.length).toBeGreaterThanOrEqual(8);
  });

  it.each(commandFiles)('%s folds --region somewhere', (file) => {
    const code = stripComments(commandSource(file));
    const foldsInHandler =
      /\bfoldRegionOption\(options\)/.test(code) ||
      /\b(?:options|opts|args)\.region\s*=\s*canonicalizeRegion\(/.test(code);
    const foldsViaShimWrapper = /\badoptRegionFlag\(/.test(code);
    expect(
      foldsInHandler || foldsViaShimWrapper,
      `${file} builds a \`cdkd local\` command but folds --region neither in its own handler ` +
        '(foldRegionOption(options) / options.region = canonicalizeRegion(...)) nor by wrapping ' +
        'its command in adoptRegionFlag(...). An unfolded region reaches cdk-local\'s ' +
        'SDK clients, the ECR host it synthesizes and the containers it starts (issue #2522).'
    ).toBe(true);
  });

  it('both arms of that predicate are actually LOAD-BEARING in the tree', () => {
    const handlerFolders: string[] = [];
    const wrapperFolders: string[] = [];
    for (const file of commandFiles) {
      const code = stripComments(commandSource(file));
      if (
        /\bfoldRegionOption\(options\)/.test(code) ||
        /\b(?:options|opts|args)\.region\s*=\s*canonicalizeRegion\(/.test(code)
      ) {
        handlerFolders.push(file);
      }
      if (/\badoptRegionFlag\(/.test(code)) wrapperFolders.push(file);
    }
    expect(handlerFolders.length).toBeGreaterThanOrEqual(4);
    expect(wrapperFolders.sort()).toEqual([
      'local-start-agentcore.ts',
      'local-start-alb.ts',
      'local-start-cloudfront.ts',
      'local-start-microvm.ts',
      'local-start-service.ts',
      'local-start-web-function.ts',
    ]);
  });
});
