import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(__filename), '..');
const REGISTER_PROVIDERS_PATH = resolve(REPO_ROOT, 'src/provisioning/register-providers.ts');
const PROVIDER_COVERAGE_PATH = resolve(REPO_ROOT, 'docs/_generated/provider-coverage.json');

export const CDK_METADATA_TYPE = 'AWS::CDK::Metadata';

export const RUNTIME_UNSUPPORTED_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Role',
  'AWS::IAM::Policy',
  'AWS::IAM::User',
  'AWS::IAM::Group',
  'AWS::IAM::InstanceProfile',
  'AWS::Lambda::LayerVersion',
  'AWS::S3::BucketPolicy',
  'AWS::CloudFormation::Stack',
  'AWS::CloudFormation::WaitCondition',
  'AWS::CloudFormation::WaitConditionHandle',
  'AWS::CloudFormation::CustomResource',
  'AWS::CDK::Metadata',
  'Custom::CDKBucketDeployment',
  'Custom::S3AutoDeleteObjects',
]);

/**
 * Must match intrinsic-function-resolver.ts. `Fn::Transform` is macro expansion and is not
 * flagged.
 */
export const HANDLED_FN: ReadonlySet<string> = new Set([
  'Fn::GetAtt',
  'Fn::Join',
  'Fn::Sub',
  'Fn::Select',
  'Fn::Split',
  'Fn::If',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
  'Fn::FindInMap',
  'Fn::Base64',
  'Fn::GetAZs',
  'Fn::Cidr',
]);

export function isCustomResource(resourceType: string): boolean {
  return (
    resourceType.startsWith('Custom::') ||
    resourceType.startsWith('AWS::CloudFormation::CustomResource')
  );
}

/**
 * Mirrors `ProviderRegistry.hasProvider`: SDK-registered and custom types pass even if
 * Cloud-Control-blocklisted.
 */
export function isRuntimeSupported(
  resourceType: string,
  sdkTypes: ReadonlySet<string>
): boolean {
  if (sdkTypes.has(resourceType)) return true;
  if (isCustomResource(resourceType)) return true;
  if (resourceType === CDK_METADATA_TYPE) return true;
  if (RUNTIME_UNSUPPORTED_TYPES.has(resourceType)) return false;
  return resourceType.startsWith('AWS::');
}

export function isTrulySupported(
  resourceType: string,
  sdkTypes: ReadonlySet<string>,
  tier3: ReadonlySet<string>
): boolean {
  if (sdkTypes.has(resourceType)) return true;
  if (isCustomResource(resourceType)) return true;
  if (resourceType === CDK_METADATA_TYPE) return true;
  return resourceType.startsWith('AWS::') && !tier3.has(resourceType);
}

export function collectIntrinsics(node: unknown, found: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectIntrinsics(item, found);
    return;
  }
  if (node !== null && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (const key of keys) {
      if (key.startsWith('Fn::')) found.add(key);
      if (key === 'Ref' && keys.length === 1) found.add('Ref');
    }
    for (const key of keys) collectIntrinsics(obj[key], found);
  }
}

export function findUnknownIntrinsics(template: TemplateShape): string[] {
  const found = new Set<string>();
  collectIntrinsics(template.Resources ?? {}, found);
  collectIntrinsics(template.Outputs ?? {}, found);
  collectIntrinsics(template.Conditions ?? {}, found);
  return [...found].filter(
    (key) => key.startsWith('Fn::') && key !== 'Fn::Transform' && !HANDLED_FN.has(key)
  );
}

export interface TemplateShape {
  Resources?: Record<string, { Type?: unknown } | null>;
  Outputs?: Record<string, unknown>;
  Conditions?: Record<string, unknown>;
}

export function extractResourceTypes(template: TemplateShape): string[] {
  const resources = template.Resources;
  if (!resources || typeof resources !== 'object') return [];
  const types = new Set<string>();
  for (const resource of Object.values(resources)) {
    const type = resource?.Type;
    if (typeof type === 'string' && type !== CDK_METADATA_TYPE) {
      types.add(type);
    }
  }
  return [...types];
}

export interface TemplateVerdict {
  readonly runtimeBad: string[];
  readonly truthBad: string[];
  readonly silentTier3: string[];
  readonly unknownIntrinsics: string[];
  readonly runtimePass: boolean;
  readonly truthPass: boolean;
}

export function judgeTemplate(
  template: TemplateShape,
  sdkTypes: ReadonlySet<string>,
  tier3: ReadonlySet<string>
): TemplateVerdict {
  const types = extractResourceTypes(template);
  const runtimeBad = types.filter((t) => !isRuntimeSupported(t, sdkTypes));
  const truthBad = types.filter((t) => !isTrulySupported(t, sdkTypes, tier3));
  const silentTier3 = types.filter(
    (t) => isRuntimeSupported(t, sdkTypes) && !isTrulySupported(t, sdkTypes, tier3)
  );
  const unknownIntrinsics = findUnknownIntrinsics(template);
  const runtimePass = runtimeBad.length === 0 && unknownIntrinsics.length === 0;
  const truthPass = truthBad.length === 0 && unknownIntrinsics.length === 0;
  return { runtimeBad, truthBad, silentTier3, unknownIntrinsics, runtimePass, truthPass };
}

export function parseRegisteredTypes(source: string): Set<string> {
  const result = new Set<string>();
  const pattern = /registry\.register\(\s*['"](AWS::[A-Za-z0-9:]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const typeName = match[1];
    if (typeName !== undefined) result.add(typeName);
  }
  return result;
}

interface ProviderCoverage {
  tier3?: unknown;
}

export function extractTier3(coverage: ProviderCoverage): Set<string> {
  const raw = Array.isArray(coverage.tier3) ? coverage.tier3 : [];
  const out = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === 'string') {
      out.add(entry);
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      const name = [obj.type, obj.typeName, obj.name].find((v) => typeof v === 'string');
      if (typeof name === 'string') out.add(name);
    }
  }
  return out;
}

function findTemplates(dir: string): { files: string[]; missing: boolean } {
  let entries: string[];
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) {
      return { files: dir.endsWith('.template.json') ? [dir] : [], missing: false };
    }
    entries = readdirSync(dir);
  } catch {
    return { files: [], missing: true };
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry === 'node_modules') continue;
    const full = join(dir, entry);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      files.push(...findTemplates(full).files);
    } else if (entry.endsWith('.template.json')) {
      files.push(full);
    }
  }
  return { files, missing: false };
}

export function rankFrequency(map: Map<string, number>): Array<[string, number]> {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export interface CorpusReport {
  readonly dirs: string[];
  readonly missingDirs: string[];
  readonly totalFiles: number;
  readonly malformedFiles: string[];
  readonly total: number;
  readonly runtimePass: number;
  readonly truthPass: number;
  /**
   * Counted per template: `runtimePass - truthPass` can go negative, since runtime is stricter
   * than truth for some types.
   */
  readonly silentTier3Templates: number;
  readonly silentTier3: Array<[string, number]>;
  readonly trulyUnsupported: Array<[string, number]>;
  readonly unknownIntrinsics: Array<[string, number]>;
}

export function measureCorpus(
  dirs: string[],
  sdkTypes: ReadonlySet<string>,
  tier3: ReadonlySet<string>
): CorpusReport {
  const files: string[] = [];
  const missingDirs: string[] = [];
  for (const dir of dirs) {
    const { files: found, missing } = findTemplates(dir);
    if (missing) missingDirs.push(dir);
    files.push(...found);
  }

  let total = 0;
  let runtimePass = 0;
  let truthPass = 0;
  let silentTier3Templates = 0;
  const malformed: string[] = [];
  const silentTier3 = new Map<string, number>();
  const trulyUnsupported = new Map<string, number>();
  const unknownIntrinsics = new Map<string, number>();

  for (const file of files) {
    let template: TemplateShape;
    try {
      template = JSON.parse(readFileSync(file, 'utf8')) as TemplateShape;
    } catch {
      malformed.push(file);
      continue;
    }
    if (!template || typeof template !== 'object') {
      malformed.push(file);
      continue;
    }
    if (!template.Resources || typeof template.Resources !== 'object') {
      continue;
    }
    total++;
    const verdict = judgeTemplate(template, sdkTypes, tier3);
    if (verdict.runtimePass) runtimePass++;
    if (verdict.truthPass) truthPass++;
    if (verdict.runtimePass && !verdict.truthPass && verdict.silentTier3.length > 0) {
      silentTier3Templates++;
    }
    for (const t of verdict.truthBad) {
      trulyUnsupported.set(t, (trulyUnsupported.get(t) ?? 0) + 1);
    }
    for (const t of verdict.silentTier3) {
      silentTier3.set(t, (silentTier3.get(t) ?? 0) + 1);
    }
    for (const fn of new Set(verdict.unknownIntrinsics)) {
      unknownIntrinsics.set(fn, (unknownIntrinsics.get(fn) ?? 0) + 1);
    }
  }

  return {
    dirs,
    missingDirs,
    totalFiles: files.length,
    malformedFiles: malformed,
    total,
    runtimePass,
    truthPass,
    silentTier3Templates,
    silentTier3: rankFrequency(silentTier3),
    trulyUnsupported: rankFrequency(trulyUnsupported),
    unknownIntrinsics: rankFrequency(unknownIntrinsics),
  };
}

function pct(n: number, total: number): string {
  if (total === 0) return '0.0';
  return ((100 * n) / total).toFixed(1);
}

export function renderReport(report: CorpusReport, sdkTypes: ReadonlySet<string>): string {
  const lines: string[] = [];
  const { total } = report;

  lines.push('');
  lines.push(`=== cdkd compatibility over ${total} template(s) ===`);
  lines.push(`Scanned dirs : ${report.dirs.join(', ')}`);
  if (report.missingDirs.length > 0) {
    lines.push(`Missing dirs : ${report.missingDirs.join(', ')} (skipped)`);
  }
  if (report.malformedFiles.length > 0) {
    lines.push(`Malformed    : ${report.malformedFiles.length} file(s) skipped (invalid JSON)`);
  }
  lines.push('');
  lines.push(
    `RUNTIME pre-flight passes : ${report.runtimePass}/${total}  (${pct(report.runtimePass, total)}%)   <- optimistic isSupportedResourceType`
  );
  lines.push(
    `TRUTH  will-deploy        : ${report.truthPass}/${total}  (${pct(report.truthPass, total)}%)   <- provider-coverage tier3 oracle`
  );
  lines.push(
    `SILENT tier-3 surface     : ${report.silentTier3Templates}/${total}  (${pct(report.silentTier3Templates, total)}%)   <- pass pre-flight but contain a tier-3 will-fail type (the headline gap)`
  );

  lines.push('');
  lines.push('--- silent tier-3 surface: types that PASS pre-flight but FAIL mid-deploy ---');
  if (report.silentTier3.length === 0) {
    lines.push('  (none in this corpus)');
  } else {
    for (const [type, count] of report.silentTier3) {
      lines.push(`  ${String(count).padStart(4)}  ${type}`);
    }
  }

  lines.push('');
  lines.push('--- all genuinely-unsupported types in corpus (TRUTH oracle) ---');
  if (report.trulyUnsupported.length === 0) {
    lines.push('  (none)');
  } else {
    for (const [type, count] of report.trulyUnsupported) {
      const tag = sdkTypes.has(type) ? '' : ' [tier3]';
      lines.push(`  ${String(count).padStart(4)}  ${type}${tag}`);
    }
  }

  lines.push('');
  lines.push('--- unknown intrinsics (Fn::* the resolver cannot handle, silently passed today) ---');
  if (report.unknownIntrinsics.length === 0) {
    lines.push('  (none)');
  } else {
    for (const [fn, count] of report.unknownIntrinsics) {
      lines.push(`  ${String(count).padStart(4)}  ${fn}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

export interface CliArgs {
  readonly json: boolean;
  readonly help: boolean;
  readonly dirs: string[];
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let json = false;
  let help = false;
  const dirs: string[] = [];
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else dirs.push(arg);
  }
  return { json, help, dirs };
}

const HELP_TEXT = [
  'Usage: node scripts/compat-corpus.ts [--json] <dir> [<dir> ...]',
  '',
  'Measure cdkd compatibility over a corpus of CloudFormation',
  '*.template.json files (scanned recursively; node_modules skipped).',
  '',
  '  --json   Emit the aggregated report as JSON instead of human text.',
  '  --help   Show this help.',
  '',
  'Two verdicts per template:',
  '  RUNTIME  what cdkd pre-flight accepts today (optimistic).',
  '  TRUTH    what will actually deploy (provider-coverage tier3 oracle).',
  'The DELTA is the silent tier-3 surface — the headline finding.',
].join('\n');

export interface CliIO {
  readonly log: (msg: string) => void;
  readonly error: (msg: string) => void;
  setExitCode(code: number): void;
}

const consoleIO: CliIO = {
  log: (msg) => console.log(msg),
  error: (msg) => console.error(msg),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

export function run(argv: readonly string[], io: CliIO = consoleIO): void {
  const args = parseCliArgs(argv);
  if (args.help) {
    io.log(HELP_TEXT);
    return;
  }
  if (args.dirs.length === 0) {
    io.error('[compat-corpus] no input directory supplied');
    io.error(HELP_TEXT);
    io.setExitCode(1);
    return;
  }

  let sdkTypes: Set<string>;
  let tier3: Set<string>;
  try {
    sdkTypes = parseRegisteredTypes(readFileSync(REGISTER_PROVIDERS_PATH, 'utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.error(`[compat-corpus] cannot read register-providers.ts: ${msg}`);
    io.setExitCode(1);
    return;
  }
  try {
    const coverage = JSON.parse(readFileSync(PROVIDER_COVERAGE_PATH, 'utf8')) as ProviderCoverage;
    tier3 = extractTier3(coverage);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.error(`[compat-corpus] cannot read provider-coverage.json: ${msg}`);
    io.error('[compat-corpus] run `vp run audit:coverage:regenerate` to (re)build it');
    io.setExitCode(1);
    return;
  }

  const report = measureCorpus(args.dirs, sdkTypes, tier3);

  if (report.total === 0) {
    io.error('[compat-corpus] no valid CloudFormation templates found in input dir(s)');
    if (report.missingDirs.length > 0) {
      io.error(`[compat-corpus] missing dir(s): ${report.missingDirs.join(', ')}`);
    }
    io.setExitCode(1);
    return;
  }

  if (args.json) {
    io.log(
      JSON.stringify(
        {
          dirs: report.dirs,
          missingDirs: report.missingDirs,
          totalFiles: report.totalFiles,
          malformedFiles: report.malformedFiles,
          total: report.total,
          runtimePass: report.runtimePass,
          truthPass: report.truthPass,
          silentTier3Templates: report.silentTier3Templates,
          silentTier3: report.silentTier3.map(([type, count]) => ({ type, count })),
          trulyUnsupported: report.trulyUnsupported.map(([type, count]) => ({ type, count })),
          unknownIntrinsics: report.unknownIntrinsics.map(([fn, count]) => ({ fn, count })),
        },
        null,
        2
      )
    );
    return;
  }

  io.log(renderReport(report, sdkTypes));
}

export function isMainModule(argv1: string | undefined, scriptPath: string): boolean {
  if (!argv1) return false;
  return resolve(argv1) === scriptPath;
}

if (isMainModule(process.argv[1], __filename)) {
  run(process.argv.slice(2));
}
