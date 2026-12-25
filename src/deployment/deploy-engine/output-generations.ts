import { randomUUID } from 'node:crypto';
import type { DeployEngine } from '../deploy-engine.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import type { NestedChildUnaddressed } from '../../provisioning/nested-stack-context.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { NESTED_OUTPUT_PREFIX, isPlainObject } from '../masked-property-fingerprints/input-walk.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { maskedPropertyFingerprint } from '../masked-property-fingerprints/core.js';
import { holdsMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import { noteSentVerdict, secretMoveOf, worstMove, type SecretMove } from './sent-verdicts.js';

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
const TEXT = '#';

const readsMapping = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(readsMapping)
    : isPlainObject(value) &&
      (Object.hasOwn(value, 'Fn::FindInMap') || Object.values(value).some(readsMapping));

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

/** A move that this run has proven of the output stays proven. */
function unprovenGeneration(now: string | undefined, started: string | undefined): string {
  const proven = now !== undefined && now !== started && !now.startsWith(UNPROVEN);
  return `${proven ? '' : UNPROVEN}${randomUUID()}`;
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
  /** Only the outputs that hold a secret from another resource. */
  onlyKnown = false
): void {
  if (engine.options.parentStackInfo === undefined) return;
  const parameters = new Set(Object.keys(template.Parameters ?? {}));
  const { outputGenerations, startedOutputGenerations: started } = engine.secretsRun;
  const next: Record<string, string> = { ...outputGenerations };
  for (const [name, output] of Object.entries(template.Outputs ?? {})) {
    if (onlyKnown && next[name] === undefined) continue;
    const value = (output as { Value?: unknown } | null)?.Value;
    const moves: SecretMove[] = [];
    eachAttributeRead(takenFnIfArms(value, conditions ?? {}), (target, attribute) => {
      if (target === logicalId) moves.push(moveOf(attribute));
    });
    const move = worstMove(moves);
    if (!followsItsResources(value, parameters)) delete next[name];
    else if (move === 'moved') next[name] = randomUUID();
    else if (move === 'unknown') next[name] = unprovenGeneration(next[name], started[name]);
  }
  engine.secretsRun.outputGenerations = next;
}

/**
 * The outputs that read a resource which was not sent though nothing proves that its value is the
 * one of before. Told to the parent only: an unchanged deploy must not write state.
 */
export function outputsInDoubt(
  engine: Pick<DeployEngine, 'secretsRun'>,
  template: CloudFormationTemplate
): string[] {
  return Object.entries(template.Outputs ?? {}).flatMap(([name, output]) => {
    let doubt = false;
    eachAttributeRead((output as { Value?: unknown } | null)?.Value, (target, attribute) => {
      doubt ||=
        engine.secretsRun.sentVerdicts.get(target)?.sent === false &&
        secretMoveOf(engine, target, attribute) !== 'same';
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
  const keys = new Map<string, SecretMove>();
  const earlier = new Map<string, SecretMove>();
  // Another template may give an output of the same resources another value.
  const sameTemplate = !(change.propertyChanges ?? []).some(({ path }) => path === 'TemplateURL');
  for (const name of names) {
    const [was, is] = [generation(before, name), generation(now, name)];
    if (was === undefined || is === undefined) keys.set(name, 'unknown');
    else if (partsOf(was)[0] !== partsOf(is)[0]) {
      const move = is.startsWith(UNPROVEN) ? 'unknown' : 'moved';
      keys.set(name, move);
      earlier.set(name, move);
    } else {
      const text = partsOf(is)[1];
      const sameText = sameTemplate || (text !== undefined && text === partsOf(was)[1]);
      keys.set(name, sameText && !inDoubt.has(keyOf(name)) ? 'same' : 'unknown');
    }
  }
  const unsent = ran?.changedNothing === true;
  // This row missed a run of the nested stack: the readers hold what it gave before that one.
  if (unsent && earlier.size > 0) engine.secretsRun.missedOutputMoves.set(logicalId, earlier);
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
  noteSentVerdict(
    engine,
    logicalId,
    settled ? new Map(names.map((name) => [name, 'same'])) : keys,
    !settled && !(unsent && earlier.size === 0 && names.every((name) => known(name)))
  );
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
