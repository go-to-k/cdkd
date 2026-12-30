import { outputTrimsOf } from '../deployment/reference-provenance-record.js';
import type { ReferenceTrims } from '../deployment/trimmed-references.js';
import { SECRET_MASK } from '../deployment/secret-redaction.js';
import { secretSegmentsOfState } from '../provisioning/secret-physical-id.js';
import { producerRecordKey } from '../state/record-keys.js';
import { importableOutputKeys } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { displayIdent, displaySafe } from '../utils/display-safe.js';
import { isSecretValuedLeaf, isSensitiveAttributeName } from '../utils/stringify.js';
import type { CrossStackResolver } from './state-resolver.js';

/** `unreadable` and `stale` mean secrecy could not be established; both must fail closed. */
export type ProducerSecretVerdict = 'secret' | 'unreadable' | 'stale';

/** `shown` holds record identifiers only, never a secret value. */
export type OpaqueSource =
  | { reason: 'unreadable'; shown: string }
  | { reason: 'redacted' }
  | { reason: 'too-deep'; shown: string };

export interface Judgement {
  verdict: ProducerSecretVerdict;
  source?: OpaqueSource | undefined;
  /** Never holds a value. Rendered only when there is no `source`. */
  detail?: string | undefined;
}

export interface JudgedValue {
  value: string | undefined;
  verdict?: ProducerSecretVerdict | undefined;
  source?: OpaqueSource | undefined;
  detail?: string | undefined;
  /** How the producer cut each reference `value` spells, by the reference's text. */
  trims?: ReferenceTrims | undefined;
}

/** No parentheses in `detail`: cdk-local renders it inside a pair of its own. */
export function withSourceDetail(judged: JudgedValue): JudgedValue {
  return judged.source === undefined
    ? judged
    : { ...judged, detail: sourceRemedy(judged.source, true) };
}

export interface ProducerSecretCheck {
  resolveImportJudged(exportName: string): Promise<JudgedValue>;
  resolveGetStackOutputJudged(
    producerStack: string,
    producerRegion: string,
    outputName: string
  ): Promise<JudgedValue>;
}

export function producerSecretCheckOf(
  resolver: CrossStackResolver | undefined
): ProducerSecretCheck | undefined {
  const r = resolver as Partial<ProducerSecretCheck> | undefined;
  const judgedImport = r?.resolveImportJudged;
  const judgedOutput = r?.resolveGetStackOutputJudged;
  if (typeof judgedImport !== 'function' || typeof judgedOutput !== 'function') return undefined;
  return {
    resolveImportJudged: (exportName) => judgedImport.call(resolver, exportName),
    resolveGetStackOutputJudged: (stack, region, output) =>
      judgedOutput.call(resolver, stack, region, output),
  };
}

export function strongerJudgement(
  a: Judgement | undefined,
  b: Judgement | undefined
): Judgement | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return strongerVerdict(a.verdict, b.verdict) === a.verdict ? a : b;
}

export function strongerVerdict(
  a: ProducerSecretVerdict | undefined,
  b: ProducerSecretVerdict | undefined
): ProducerSecretVerdict | undefined {
  if (a === 'secret' || b === 'secret') return 'secret';
  return a ?? b;
}

const SEGMENT_SUBSTRING_FLOOR = 4;

/**
 * Shortest name-judged leaf counted as a secret, matched only as the whole value: shorter ones can
 * be ordinary (`strict`, `true`).
 */
const NAMED_LEAF_EXACT_FLOOR = 8;

const NAMED_LEAF_FLOOR = 16;

function namedLeaves(
  name: string,
  value: unknown,
  out: { path: string; leaf: string }[] = []
): { path: string; leaf: string }[] {
  if (typeof value === 'string') out.push({ path: name, leaf: value });
  else if (Array.isArray(value)) value.forEach((v, i) => namedLeaves(`${name}.${i}`, v, out));
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) namedLeaves(`${name}.${k}`, v, out);
  }
  return out;
}

const withoutIndices = (path: string): string =>
  path
    .split('.')
    .filter((segment) => !/^\d+$/.test(segment))
    .join('.');

const isPlaintext = (n: string): boolean =>
  n !== '' && n !== SECRET_MASK && !n.includes('{{resolve:');

export interface ProducerSecretNeedles {
  segments: string[];
  typed: string[];
  named: string[];
}

export function producerSecretNeedles(state: unknown): ProducerSecretNeedles {
  const segments = secretSegmentsOfState(state).filter(isPlaintext);
  const typed: string[] = [];
  const named: string[] = [];
  const resources =
    state !== null && typeof state === 'object'
      ? (state as { resources?: unknown }).resources
      : undefined;
  if (resources !== null && typeof resources === 'object' && !Array.isArray(resources)) {
    for (const record of Object.values(resources)) {
      if (record === null || typeof record !== 'object') continue;
      const r = record as { resourceType?: unknown; attributes?: unknown };
      const attributes = r.attributes;
      if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) {
        continue;
      }
      const type = typeof r.resourceType === 'string' ? r.resourceType : undefined;
      for (const [name, stored] of Object.entries(attributes)) {
        for (const { path, leaf } of namedLeaves(name, stored)) {
          if (!isPlaintext(leaf)) continue;
          const verdict = isSecretValuedLeaf(type, withoutIndices(path));
          if (verdict === 'exact') typed.push(leaf);
          // A member under a credential container can be any value (a Region, `true`), hence the
          // higher floor.
          else if (
            (verdict === 'under' && leaf.length >= NAMED_LEAF_FLOOR) ||
            (isSensitiveAttributeName(path) && leaf.length >= NAMED_LEAF_EXACT_FLOOR)
          ) {
            named.push(leaf);
          }
        }
      }
    }
  }
  return { segments, typed, named };
}

function holds(value: string, needle: string, floor: number): boolean {
  return value === needle || (needle.length >= floor && value.includes(needle));
}

interface TreeSummary {
  segments: Set<string>;
  typed: Set<string>;
  named: Set<string>;
  unverified: Set<string>;
  opaqueSource: OpaqueSource | undefined;
}

const emptySummary = (): TreeSummary => ({
  segments: new Set(),
  typed: new Set(),
  named: new Set(),
  unverified: new Set(),
  opaqueSource: undefined,
});

function verdictOf(summary: TreeSummary, served: string): Judgement | undefined {
  const secret: Judgement = { verdict: 'secret' };
  for (const s of summary.segments) if (holds(served, s, SEGMENT_SUBSTRING_FLOOR)) return secret;
  for (const t of summary.typed) if (holds(served, t, SEGMENT_SUBSTRING_FLOOR)) return secret;
  for (const n of summary.named) if (holds(served, n, NAMED_LEAF_FLOOR)) return secret;
  if (summary.opaqueSource !== undefined) {
    return { verdict: 'unreadable', source: summary.opaqueSource };
  }
  for (const u of summary.unverified) {
    if (holds(served, u, NAMED_LEAF_FLOOR)) return { verdict: 'unreadable' };
  }
  return undefined;
}

export function servedOutputValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const MAX_NESTED_DEPTH = 32;

function sourcesOf(state: unknown): ({ stackName: string; region: string } | 'redacted')[] {
  if (state === null || typeof state !== 'object') return [];
  const out: ({ stackName: string; region: string } | 'redacted')[] = [];
  for (const list of [
    (state as { imports?: unknown }).imports,
    (state as { outputReads?: unknown }).outputReads,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue;
      const { sourceStack, sourceRegion } = entry as {
        sourceStack?: unknown;
        sourceRegion?: unknown;
      };
      if (typeof sourceStack !== 'string' || typeof sourceRegion !== 'string') continue;
      if (sourceStack === SECRET_MASK || sourceStack.includes('{{resolve:')) out.push('redacted');
      else if (sourceStack !== '') out.push({ stackName: sourceStack, region: sourceRegion });
    }
  }
  return out;
}

type RecordRead = { state: unknown } | 'absent' | 'error';

interface TreeNode {
  stackName: string;
  region: string;
  state: unknown;
  depth: number;
}

export class ProducerSecretReader {
  private readonly reads = new Map<string, Promise<RecordRead>>();
  private readonly getState: (
    stackName: string,
    region: string
  ) => Promise<{ state: unknown } | null | undefined>;
  private readonly debug: (message: string) => void;
  private readonly listStacks:
    | (() => Promise<readonly { stackName: string; region?: string | undefined }[]>)
    | undefined;
  private listed:
    | Promise<readonly { stackName: string; region?: string | undefined }[] | 'error'>
    | undefined;

  public constructor(
    getState: (stackName: string, region: string) => Promise<{ state: unknown } | null | undefined>,
    debug: (message: string) => void,
    listStacks?: () => Promise<readonly { stackName: string; region?: string | undefined }[]>
  ) {
    this.getState = getState;
    this.debug = debug;
    this.listStacks = listStacks;
  }

  /**
   * `outputReads[].sourceRegion` is persisted case-folded, but the record key keeps the deploy's
   * spelling.
   */
  private async readSource(
    stackName: string,
    region: string
  ): Promise<{ state: unknown; region: string } | 'absent' | 'error'> {
    const exact = await this.read(stackName, region);
    if (typeof exact === 'object') return { state: exact.state, region };
    if (exact === 'error' || this.listStacks === undefined) return exact;
    const list = this.listStacks;
    this.listed ??= Promise.resolve()
      .then(() => list())
      .catch((err: unknown) => {
        this.debug(
          `state listing failed while checking a cross-stack value for secrets: ${displaySafe(describeAwsFailure(err).detail)}`
        );
        return 'error' as const;
      });
    const refs = await this.listed;
    if (refs === 'error') return 'error';
    const folded = canonicalizeRegion(region);
    const variants = refs.filter(
      (ref) =>
        ref.stackName === stackName &&
        ref.region !== undefined &&
        ref.region !== region &&
        canonicalizeRegion(ref.region) === folded
    );
    let failed = false;
    for (const ref of variants) {
      const got = await this.read(stackName, ref.region!);
      if (typeof got === 'object') return { state: got.state, region: ref.region! };
      if (got === 'error') failed = true;
    }
    return failed ? 'error' : 'absent';
  }

  private read(stackName: string, region: string): Promise<RecordRead> {
    const key = producerRecordKey(stackName, region);
    let read = this.reads.get(key);
    if (read === undefined) {
      read = Promise.resolve()
        .then(() => this.getState(stackName, region))
        .then(
          (got): RecordRead =>
            got === null || got === undefined || got.state === undefined
              ? 'absent'
              : { state: got.state },
          (err: unknown): RecordRead => {
            this.debug(
              `state read failed for ${displayIdent(stackName)} (${displayIdent(region)}) while checking a cross-stack value for secrets: ${displaySafe(describeAwsFailure(err).detail)}`
            );
            return 'error';
          }
        );
      this.reads.set(key, read);
    }
    return read;
  }

  /**
   * A source with no record is outside cdkd (e.g. after `cdkd export`): skip it. An unreadable one
   * fails closed.
   */
  private async summarize(stackName: string, region: string, state: unknown): Promise<TreeSummary> {
    const summary = emptySummary();
    const visited = new Set([producerRecordKey(stackName, region)]);
    let frontier: TreeNode[] = [{ stackName, region, state, depth: 0 }];
    while (frontier.length > 0) {
      const next: TreeNode[] = [];
      // Test and set `visited` before each await, so cyclic reads never walk twice or wait on each
      // other.
      const claim = (name: string, at: string): boolean => {
        const key = producerRecordKey(name, at);
        if (visited.has(key)) return false;
        visited.add(key);
        return true;
      };
      await Promise.all(
        frontier.map(async (node) => {
          const own = producerSecretNeedles(node.state);
          for (const v of own.segments) summary.segments.add(v);
          for (const v of own.typed) summary.typed.add(v);
          for (const v of own.named) summary.named.add(v);
          const deeper = node.depth + 1;
          const resources =
            node.state !== null && typeof node.state === 'object'
              ? (node.state as { resources?: unknown }).resources
              : undefined;
          const rows =
            resources !== null && typeof resources === 'object' && !Array.isArray(resources)
              ? Object.entries(resources)
              : [];
          const nested = rows.map(async ([logicalId, record]) => {
            if (record === null || typeof record !== 'object') return;
            const r = record as { resourceType?: unknown; attributes?: unknown };
            if (r.resourceType !== NESTED_STACK_TYPE) return;
            const childName = `${node.stackName}~${logicalId}`;
            if (!claim(childName, node.region)) return;
            const child =
              deeper <= MAX_NESTED_DEPTH ? await this.read(childName, node.region) : 'error';
            if (typeof child === 'object') {
              next.push({
                stackName: childName,
                region: node.region,
                state: child.state,
                depth: deeper,
              });
              return;
            }
            for (const { leaf } of namedLeaves('', r.attributes)) {
              if (isPlaintext(leaf)) summary.unverified.add(leaf);
            }
          });
          const sources = sourcesOf(node.state).map(async (source) => {
            if (source === 'redacted') {
              summary.opaqueSource ??= { reason: 'redacted' };
              return;
            }
            const shown = `${displayIdent(source.stackName)} (${displayIdent(source.region)})`;
            if (deeper > MAX_NESTED_DEPTH) {
              summary.opaqueSource ??= { reason: 'too-deep', shown };
              return;
            }
            if (!claim(source.stackName, source.region)) return;
            const got = await this.readSource(source.stackName, source.region);
            if (got === 'error') summary.opaqueSource ??= { reason: 'unreadable', shown };
            else if (got !== 'absent') {
              next.push({
                stackName: source.stackName,
                region: got.region,
                state: got.state,
                depth: deeper,
              });
            }
          });
          await Promise.all([...nested, ...sources]);
        })
      );
      frontier = next;
    }
    return summary;
  }

  public async judge(
    stackName: string,
    region: string,
    state: unknown,
    served: string
  ): Promise<Judgement | undefined> {
    return verdictOf(await this.summarize(stackName, region, state), served);
  }

  public async trimsIndexed(
    producerStack: string,
    producerRegion: string,
    exportName: string,
    value: unknown
  ): Promise<ReferenceTrims | undefined> {
    const got = await this.read(producerStack, producerRegion);
    return typeof got === 'object' ? outputTrimsOf(got.state, exportName, value) : undefined;
  }

  public async judgeIndexed(
    producerStack: string,
    producerRegion: string,
    exportName: string,
    served: string
  ): Promise<Judgement | undefined> {
    const got = await this.read(producerStack, producerRegion);
    if (got === 'absent') return { verdict: 'stale' };
    if (got === 'error') return { verdict: 'unreadable' };
    const state = got.state;
    const verdict = await this.judge(producerStack, producerRegion, state, served);
    if (verdict?.verdict === 'secret') return verdict;
    const outputs = (state as { outputs?: unknown }).outputs;
    const current =
      outputs !== null &&
      typeof outputs === 'object' &&
      importableOutputKeys(state as Parameters<typeof importableOutputKeys>[0]).includes(exportName)
        ? servedOutputValue((outputs as Record<string, unknown>)[exportName])
        : undefined;
    return current !== served ? { verdict: 'stale' } : verdict;
  }
}

function sourceRemedy(source: OpaqueSource, bare = false): string {
  if (source.reason === 'redacted') {
    return 'the producer re-exports from a stack whose name is recorded masked, so cdkd cannot find its state';
  }
  if (source.reason === 'too-deep') {
    return `the producer re-exports from ${source.shown}, beyond the ${MAX_NESTED_DEPTH}-level re-export bound`;
  }
  const remedy = bare
    ? '; retry, or upgrade cdkd for a newer-schema record'
    : ' (retry; or a newer-schema record needs a cdkd upgrade)';
  return `the producer re-exports from ${source.shown}, whose state cdkd could not read${remedy}`;
}

export function producerSecretArgvReason(judgement: Judgement): string {
  const tail =
    'which cdkd will not put on the docker run command line; pass the value through Environment or Secrets instead';
  if (judgement.verdict === 'secret') {
    return `resolved a cross-stack value holding a secret of the producer stack, ${tail}`;
  }
  if (judgement.verdict === 'stale') {
    return `resolved a cross-stack value the producer stack no longer exports (a stale exports index entry), so cdkd could not check it for secrets, ${tail}`;
  }
  if (judgement.source !== undefined) {
    return `resolved a cross-stack value cdkd could not check for secrets: ${sourceRemedy(judgement.source)}, ${tail}`;
  }
  if (judgement.detail !== undefined) {
    // cdkd-raw-beside-safe: `tail` is this function's own literal sentence.
    return `resolved a cross-stack value cdkd could not check for secrets: ${displaySafe(judgement.detail)}, ${tail}`;
  }
  return `resolved a cross-stack value whose producer stack's state cdkd could not read to check it for secrets, ${tail}`;
}

export function producerSecretValueFromReason(judgement: Judgement): string {
  if (judgement.verdict === 'secret') {
    return 'ValueFrom resolved a cross-stack value holding a secret of the producer stack, rather than naming a Secrets Manager secret or an SSM parameter';
  }
  if (judgement.verdict === 'stale') {
    return 'ValueFrom resolved a cross-stack value the producer stack no longer exports (a stale exports index entry), which cdkd could not check for secrets';
  }
  if (judgement.source !== undefined) {
    return `ValueFrom resolved a cross-stack value cdkd could not check for secrets: ${sourceRemedy(judgement.source)}`;
  }
  if (judgement.detail !== undefined) {
    return `ValueFrom resolved a cross-stack value cdkd could not check for secrets: ${displaySafe(judgement.detail)}`;
  }
  return "ValueFrom resolved a cross-stack value whose producer stack's state cdkd could not read to check it for secrets";
}
