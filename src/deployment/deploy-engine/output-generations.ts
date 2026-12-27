import { randomUUID } from 'node:crypto';
import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import type { NestedChildUnaddressed } from '../../provisioning/nested-stack-context.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { NESTED_OUTPUT_PREFIX, isPlainObject } from '../masked-property-fingerprints/input-walk.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { maskedPropertyFingerprint } from '../masked-property-fingerprints/core.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { outputsReading } from './template-readers.js';
import {
  noteSentVerdict,
  secretMoveOf,
  secretRotationOf,
  worstMove,
  type SecretMove,
} from './sent-verdicts.js';

export type OutputGenerations = Readonly<Record<string, string>>;

/** The recorded generations; a malformed field reads as none. */
export function outputGenerationsOf(field: unknown): OutputGenerations {
  if (!isPlainObject(field)) return {};
  return Object.fromEntries(
    Object.entries(field).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  );
}

/**
 * Whether the value of an output can change only with a resource it reads: a parameter it reads, or
 * a condition on one, may move alone.
 */
function followsItsResources(value: unknown, parameters: ReadonlySet<string>): boolean {
  let follows = true;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isPlainObject(node)) return;
    if (Object.hasOwn(node, 'Fn::If')) follows = false;
    if (typeof node['Ref'] === 'string' && parameters.has(node['Ref'])) follows = false;
    const sub = node['Fn::Sub'];
    const text = Array.isArray(sub) ? (sub[0] as unknown) : sub;
    if (typeof text === 'string') {
      for (const [, name] of text.matchAll(/\$\{([^!}]+)\}/g)) {
        if (parameters.has(name!.trim())) follows = false;
      }
    }
    Object.values(node).forEach(visit);
  };
  visit(value);
  return follows;
}

const UNPROVEN = 'unproven:';
/** Written another way: its secrets stayed, or are not proven to have. Ends in the earlier id. */
const REWRITTEN = 'rewritten:';
const REWRITTEN_UNPROVEN = 'rewritten-unproven:';
const TEXT = '#';

const readsMapping = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(readsMapping)
    : isPlainObject(value) &&
      (Object.hasOwn(value, 'Fn::FindInMap') || Object.values(value).some(readsMapping));

/** Call where a resource was put back: nothing tells which outputs that moved. */
export const unprovenGenerations = (generations: OutputGenerations): OutputGenerations =>
  Object.fromEntries(Object.keys(generations).map((name) => [name, `${UNPROVEN}${randomUUID()}`]));

/** `generations` with what each output is built from, for a parent that runs another template. */
export function withOutputTexts(
  generations: OutputGenerations,
  template: CloudFormationTemplate
): OutputGenerations {
  return Object.fromEntries(
    Object.entries(generations).map(([name, generation]) => {
      const value = (template.Outputs?.[name] as { Value?: unknown } | undefined)?.Value;
      return [
        name,
        value === undefined || readsMapping(value)
          ? generation
          : `${generation}${TEXT}${maskedPropertyFingerprint(value)}`,
      ];
    })
  );
}

const partsOf = (generation: string): [string, string | undefined] => {
  const at = generation.indexOf(TEXT);
  return at < 0
    ? [generation, undefined]
    : [generation.slice(0, at), generation.slice(at + TEXT.length)];
};

interface OutputMove {
  move: SecretMove;
  /** What its secrets did apart from how it is written. */
  rotation: SecretMove;
}

const idOf = (generation: string | undefined): string =>
  generation === undefined
    ? ''
    : partsOf(generation)[0]
        .replace(/^[a-z-]+:/, '')
        .split(':')[0]!;

function moveBetween(was: string | undefined, is: string | undefined): OutputMove {
  if (is === undefined || idOf(was) === idOf(is)) return { move: 'same', rotation: 'same' };
  if (is.startsWith(UNPROVEN)) return { move: 'unknown', rotation: 'unknown' };
  // Another generation came between, so what the last step kept proves nothing.
  if (partsOf(is)[0].split(':')[2] !== idOf(was)) return { move: 'moved', rotation: 'moved' };
  return { move: 'moved', rotation: is.startsWith(REWRITTEN) ? 'same' : 'unknown' };
}

/** What this run knew of the output already stays known. */
function nextGeneration(
  now: string | undefined,
  started: string | undefined,
  { move, rotation }: OutputMove
): string {
  const earlier = moveBetween(started, now);
  if (worstMove([earlier.move, move]) === 'unknown') return `${UNPROVEN}${randomUUID()}`;
  const worst = worstMove([earlier.rotation, rotation]);
  if (worst === 'moved') return randomUUID();
  return `${worst === 'same' ? REWRITTEN : REWRITTEN_UNPROVEN}${randomUUID()}:${idOf(started)}`;
}

/**
 * Call when a create or an update of `logicalId` ended that may have moved a secret, before the save
 * that records it: each output that reads it gets another generation in that same save.
 */
export function noteMovedOutputs(
  engine: Pick<DeployEngine, 'secretsRun' | 'options'>,
  logicalId: string,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean> | undefined,
  moveOf: (attribute: string | undefined) => SecretMove,
  rotationOf: (attribute: string | undefined) => SecretMove,
  /** Of an output without a generation: whether this attribute may bring a secret into it. */
  mayBeSecret: (attribute: string | undefined) => boolean = () => true
): void {
  if (engine.options.parentStackInfo === undefined) return;
  const { outputGenerations, startedOutputGenerations: started } = engine.secretsRun;
  const next: Record<string, string> = { ...outputGenerations };
  // No other output can change: it neither reads the resource nor has a mark to drop.
  const names = new Set([...outputsReading(template, logicalId), ...Object.keys(next)]);
  if (names.size === 0) return;
  const parameters = new Set(Object.keys(template.Parameters ?? {}));
  for (const name of names) {
    if (!Object.hasOwn(template.Outputs ?? {}, name)) continue;
    const value = (template.Outputs![name] as { Value?: unknown } | null)?.Value;
    const moves: SecretMove[] = [];
    const rotations: SecretMove[] = [];
    let secret = next[name] !== undefined;
    eachAttributeRead(takenFnIfArms(value, conditions ?? {}), (target, attribute) => {
      if (target !== logicalId) return;
      secret ||= mayBeSecret(attribute);
      moves.push(moveOf(attribute));
      rotations.push(rotationOf(attribute));
    });
    if (!secret) continue;
    const move = worstMove(moves);
    if (!followsItsResources(value, parameters)) delete next[name];
    else if (move !== 'same') {
      const rotation = worstMove(rotations);
      next[name] = nextGeneration(next[name], started[name], { move, rotation });
    }
  }
  engine.secretsRun.outputGenerations = next;
}

/** Outputs that read no resource. Told to the parent only. */
export function outputsOfParameters(
  engine: Pick<DeployEngine, 'templateParser'>,
  template: CloudFormationTemplate
): string[] {
  return Object.entries(template.Outputs ?? {}).flatMap(([name, output]) => {
    const value = (output as { Value?: unknown } | null)?.Value;
    const reads = [...engine.templateParser.extractReferences(value)];
    return reads.some((id) => Object.hasOwn(template.Resources, id)) ? [] : [name];
  });
}

/** What this run left with an earlier value of a producer, and what reads that. */
function heldBack(
  engine: Pick<DeployEngine, 'secretsRun' | 'templateParser'>,
  template: CloudFormationTemplate
): ReadonlySet<string> {
  const { owedReaders, unrevertedReaders } = engine.secretsRun;
  const held = new Set(unrevertedReaders.keys());
  for (const readers of owedReaders.values()) for (const id of readers.keys()) held.add(id);
  if (held.size === 0) return held;
  const reads = Object.entries(template.Resources).map(
    ([id, { Properties }]) => [id, engine.templateParser.extractReferences(Properties)] as const
  );
  for (let size = -1; size !== held.size;) {
    size = held.size;
    for (const [id, targets] of reads) if ([...targets].some((t) => held.has(t))) held.add(id);
  }
  return held;
}

/**
 * The outputs that read a resource which was not sent though nothing proves that its value is the
 * one of before. Told to the parent only: an unchanged deploy must not write state.
 */
export function outputsInDoubt(
  engine: Pick<DeployEngine, 'secretsRun' | 'templateParser'>,
  template: CloudFormationTemplate
): string[] {
  const held = heldBack(engine, template);
  return Object.entries(template.Outputs ?? {}).flatMap(([name, output]) => {
    let doubt = false;
    eachAttributeRead((output as { Value?: unknown } | null)?.Value, (target, attribute) => {
      doubt ||=
        held.has(target) ||
        (engine.secretsRun.sentVerdicts.get(target)?.sent === false &&
          secretMoveOf(engine, target, attribute) !== 'same');
    });
    return doubt ? [name] : [];
  });
}

/**
 * Call when a nested stack ran, before its readers: tells them which of its outputs moved, as a
 * producer of this stack does. Returns whether the child sent nothing and every output is proven
 * the one of before.
 */
export function noteChildOutputs(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  change: ResourceChange,
  record: ResourceState | undefined,
  attributes: Readonly<Record<string, unknown>>,
  ran: NestedChildUnaddressed | undefined,
  inputsUnchanged: boolean
): boolean {
  const now = outputGenerationsOf(ran?.outputGenerations);
  engine.secretsRun.childOutputGenerations.set(logicalId, now);
  if (record === undefined) return false;
  const before = outputGenerationsOf(record.nestedOutputGenerations);
  const names = Object.keys(attributes).filter((name) => name.startsWith(NESTED_OUTPUT_PREFIX));
  const keyOf = (name: string): string => name.slice(NESTED_OUTPUT_PREFIX.length);
  const generation = (from: OutputGenerations, name: string): string | undefined =>
    Object.hasOwn(from, keyOf(name)) ? from[keyOf(name)] : undefined;
  const known = (name: string): boolean =>
    generation(before, name) !== undefined && generation(now, name) !== undefined;
  const inDoubt = new Set(ran?.outputsInDoubt);
  const ofParameters = new Set(ran?.outputsOfParameters);
  const passed = secretRotationOf(engine, logicalId, 'Parameters');
  const keys = new Map<string, SecretMove>();
  const rewritten = new Map<string, SecretMove>();
  const earlier = new Map<string, SecretMove>();
  let builtAnew = false;
  const unsent = ran?.changedNothing === true;
  // Another template may give an output of the same resources another value.
  const sameTemplate = !(change.propertyChanges ?? []).some(({ path }) => path === 'TemplateURL');
  for (const name of names) {
    const [was, is] = [generation(before, name), generation(now, name)];
    const recorded = record.attributes?.[name];
    if (
      recorded === attributes[name] &&
      !holdsMaskLeaf(recorded) &&
      !valueMentionsDynamicReference(recorded)
    ) {
      // Public, or it would be recorded masked.
      keys.set(name, 'same');
    } else if (was === undefined || is === undefined) {
      keys.set(name, 'unknown');
      // Only a run whose row a rollback put back leaves a generation the row does not name.
      if (unsent && is !== undefined) earlier.set(name, 'unknown');
      if (passed !== undefined && ofParameters.has(keyOf(name))) rewritten.set(name, passed);
    } else if (partsOf(was)[0] !== partsOf(is)[0]) {
      const { move, rotation } = moveBetween(was, is);
      keys.set(name, move);
      if (rotation !== move && !inDoubt.has(keyOf(name))) rewritten.set(name, rotation);
      // One that this run did not supply missed an earlier run of the nested stack as well.
      if (unsent || holdsMaskLeaf(attributes[name])) earlier.set(name, move);
    } else {
      const text = partsOf(is)[1];
      const sameText = sameTemplate || (text !== undefined && text === partsOf(was)[1]);
      builtAnew ||= !sameText;
      const rebuilt = !sameText && text !== undefined && partsOf(was)[1] !== undefined;
      keys.set(
        name,
        rebuilt ? 'moved' : sameText && !inDoubt.has(keyOf(name)) ? 'same' : 'unknown'
      );
    }
  }
  // This row missed a run of the nested stack: the readers hold what it gave before that one.
  if (earlier.size > 0) engine.secretsRun.missedOutputMoves.set(logicalId, earlier);
  const settled =
    ran?.changedNothing === true &&
    inDoubt.size === 0 &&
    (inputsUnchanged ||
      (sameTemplate &&
        (change.propertyChanges ?? []).every(({ noEchoPromoted }) => noEchoPromoted === true))) &&
    names.every((name) => {
      const [was, is] = [generation(before, name), generation(now, name)];
      return was === is && (was !== undefined || inputsUnchanged || !holdsMask(record, name));
    });
  const sent =
    !settled &&
    (builtAnew || !(unsent && earlier.size === 0 && names.every((name) => known(name))));
  noteSentVerdict(
    engine,
    logicalId,
    settled ? new Map(names.map((name) => [name, 'same'])) : keys,
    sent,
    rewritten
  );
  if (!sent) engine.secretsRun.quietChildRuns.add(logicalId);
  return settled;
}

const holdsMask = (record: ResourceState, name: string): boolean =>
  holdsMaskLeaf(record.attributes?.[name]);

/** `record` with the generations of the outputs its nested stack gave in this run. */
export function withChildOutputGenerations(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  record: ResourceState
): ResourceState {
  const now = engine.secretsRun.childOutputGenerations.get(logicalId);
  if (now === undefined) return record;
  const { nestedOutputGenerations: _before, ...rest } = record;
  return Object.keys(now).length === 0 ? rest : { ...rest, nestedOutputGenerations: { ...now } };
}

/**
 * Call before a rollback: a row it puts back takes the outputs of before again, so the next run
 * of the nested stack sees that they moved.
 */
export function settleChildOutputGenerations(
  engine: Pick<DeployEngine, 'secretsRun'>,
  resources: Record<string, ResourceState>
): void {
  for (const id of engine.secretsRun.childOutputGenerations.keys()) {
    const record = Object.hasOwn(resources, id) ? resources[id] : undefined;
    if (record !== undefined) resources[id] = withChildOutputGenerations(engine, id, record);
  }
  engine.secretsRun.childOutputGenerations.clear();
}

/** What a nested stack's run tells the stack above about its outputs. */
export function outputsOfChild(
  child: DeployEngine,
  template: CloudFormationTemplate
):
  | (Pick<
      NestedChildUnaddressed,
      'outputGenerations' | 'outputsInDoubt' | 'outputsOfParameters' | 'owing'
    > & { quietRuns: number })
  | undefined {
  return (
    child.secretsRun && {
      quietRuns: child.secretsRun.quietChildRuns.size,
      outputGenerations: withOutputTexts(child.secretsRun.outputGenerations, template),
      outputsInDoubt: outputsInDoubt(child, template),
      outputsOfParameters: outputsOfParameters(child, template),
      ...(child.secretsRun.owing && { owing: true as const }),
    }
  );
}

/** What the automatic rollback of a failed run left behind. */
export const leftByRollback = (engine: DeployEngine): { undone: boolean; owing: boolean } => ({
  undone: engine.secretsRun?.updatesUndone === true,
  owing: engine.secretsRun?.owing === true,
});
