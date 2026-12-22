import { isCreateOnlyCredentialAttribute } from '../provisioning/create-only-credential-attributes.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { displayIdent } from '../utils/display-safe.js';
import { carriesSecretMask } from './secret-redaction/mask-only.js';
import type { RedactedAttributeRead } from './intrinsic-resolver/context/refusals.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';

/**
 * A resource this deploy creates or updates that reads a create-only
 * credential (`create-only-credential-attributes.ts`) of a producer whose
 * record holds only the mask, and which this deploy does not create again
 * (go-to-k/cdkd#8832). The provision would read the mask and refuse, after
 * earlier resources were written; the plan refuses it before any AWS write,
 * and `cdkd diff` warns with the same text.
 */
export interface CreateOnlyCredentialRead {
  consumer: string;
  producer: string;
  producerType: string;
  attribute: string;
}

/**
 * Every such read of the plan. Reads state and the template only. A reference
 * under `Fn::If` is left to the provision, which resolves the branch; so is a
 * producer the plan replaces or creates (its new credential is in hand) and a
 * record still holding the plaintext (written before go-to-k/cdkd#8832; the
 * value is there, and this deploy's save masks it).
 */
export function findCreateOnlyCredentialReads(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  resources: Readonly<Record<string, ResourceState>>;
  template: CloudFormationTemplate;
  /** `--recreate-via-*` targets: re-created, so their new credential is in hand. */
  recreateTargets?: ReadonlySet<string> | undefined;
}): CreateOnlyCredentialRead[] {
  const found: CreateOnlyCredentialRead[] = [];
  const definitions = input.template.Resources ?? {};
  for (const [consumer, change] of input.changes) {
    if (change.changeType !== 'CREATE' && change.changeType !== 'UPDATE') continue;
    const definition = Object.hasOwn(definitions, consumer) ? definitions[consumer] : undefined;
    if (definition === undefined) continue;
    const seen = new Set<string>();
    for (const [producer, attribute] of getAttReadsOutsideIf(definition.Properties)) {
      const key = `${producer}\u0000${attribute}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const record = Object.hasOwn(input.resources, producer)
        ? input.resources[producer]
        : undefined;
      const producerType =
        (Object.hasOwn(definitions, producer) ? definitions[producer]?.Type : undefined) ??
        record?.resourceType;
      if (!isCreateOnlyCredentialAttribute(producerType, attribute)) continue;
      if (record === undefined) continue;
      const producerChange = input.changes.get(producer);
      if (producerChange?.changeType === 'CREATE') continue;
      if (input.recreateTargets?.has(producer) === true) continue;
      if (
        producerChange !== undefined &&
        (producerChange.resourceType !== record.resourceType ||
          (producerChange.propertyChanges ?? []).some((pc) => pc.requiresReplacement))
      ) {
        continue;
      }
      const recorded = record.attributes?.[attribute];
      if (recorded !== undefined && !carriesSecretMask(recorded)) continue;
      found.push({ consumer, producer, producerType: producerType!, attribute });
    }
  }
  return found;
}

/** The refusal text for {@link findCreateOnlyCredentialReads}'s findings. */
export function renderCreateOnlyCredentialReads(
  reads: readonly CreateOnlyCredentialRead[]
): string {
  const lines = reads.map(
    (read) =>
      `  - ${displayIdent(read.consumer)} reads ${displayIdent(read.producer)}.${read.attribute} (${read.producerType})`
  );
  return (
    `Cannot create or update a resource that reads a credential AWS returns only when ` +
    `it is created:\n${lines.join('\n')}\n` +
    `cdkd keeps that value out of state, so after the deploy that created the credential ` +
    `it cannot supply it again. Create a new credential in the same deploy instead: for an ` +
    `AWS::IAM::AccessKey, change its Serial property (for example, increment it). The old ` +
    `key is then deleted, so everything that uses it must switch to the new one.`
  );
}

/** `[logicalId, attribute]` of every `Fn::GetAtt` read not under `Fn::If`. */
function getAttReadsOutsideIf(node: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      const [name, operand] = entries[0]!;
      if (name === 'Fn::If') return;
      if (name === 'Fn::GetAtt') {
        const read = getAttOperand(operand);
        if (read !== undefined) out.push(read);
        return;
      }
      if (name === 'Fn::Sub') {
        const text = Array.isArray(operand) ? operand[0] : operand;
        if (typeof text === 'string') {
          for (const match of text.matchAll(/\$\{([^!}][^}]*)\}/g)) {
            const read = dottedRead(match[1]!.trim());
            if (read !== undefined) out.push(read);
          }
        }
        if (Array.isArray(operand)) walk(operand[1]);
        return;
      }
    }
    for (const [, child] of entries) walk(child);
  };
  walk(node);
  return out;
}

function getAttOperand(operand: unknown): [string, string] | undefined {
  if (typeof operand === 'string') return dottedRead(operand);
  if (
    Array.isArray(operand) &&
    operand.length === 2 &&
    typeof operand[0] === 'string' &&
    typeof operand[1] === 'string'
  ) {
    return [operand[0], operand[1]];
  }
  return undefined;
}

function dottedRead(text: string): [string, string] | undefined {
  const dot = text.indexOf('.');
  if (dot <= 0 || dot === text.length - 1) return undefined;
  return [text.slice(0, dot), text.slice(dot + 1)];
}

/** A cross-stack read this plan would serve only the mask (go-to-k/cdkd#8832). */
export interface MaskedCrossStackRead {
  consumer: string;
  /** The read's masked description, as the provision's refusal renders it. */
  display: string;
}

/**
 * Every `Fn::ImportValue` / `Fn::GetStackOutput` of a resource this plan
 * creates or updates that would resolve to the mask: the producing stack
 * recorded only `***` (an access key's secret, a `NoEcho` value) and this
 * process did not produce the value again. Resolved through the deploy's own
 * resolver, so a value a producer deployed earlier in this run recovers as it
 * does at provision. A read under `Fn::If` is left to the provision.
 */
export async function findMaskedCrossStackReads(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  /** Resolves `node` with `reads` as the context's redacted-read bag. */
  resolve: (node: unknown, reads: RedactedAttributeRead[]) => Promise<unknown>;
}): Promise<MaskedCrossStackRead[]> {
  const found: MaskedCrossStackRead[] = [];
  const definitions = input.template.Resources ?? {};
  for (const [consumer, change] of input.changes) {
    if (change.changeType !== 'CREATE' && change.changeType !== 'UPDATE') continue;
    const definition = Object.hasOwn(definitions, consumer) ? definitions[consumer] : undefined;
    if (definition === undefined) continue;
    for (const node of crossStackReadsOutsideIf(definition.Properties)) {
      const reads: RedactedAttributeRead[] = [];
      try {
        await input.resolve(node, reads);
      } catch {
        // Any other failure is the provision's to report.
        continue;
      }
      for (const read of reads) {
        if (read.kind === 'cross-stack') found.push({ consumer, display: read.display });
      }
    }
  }
  return found;
}

/** The refusal text for {@link findMaskedCrossStackReads}'s findings. */
export function renderMaskedCrossStackReads(reads: readonly MaskedCrossStackRead[]): string {
  const lines = reads.map((read) => `  - ${displayIdent(read.consumer)} reads ${read.display}`);
  return (
    `Cannot create or update a resource that reads a value another stack's state holds ` +
    `only as ***:\n${lines.join('\n')}\n` +
    `The producing stack keeps the value out of state (a credential AWS returns only when ` +
    `it is created, such as an AWS::IAM::AccessKey's SecretAccessKey, or a NoEcho value), ` +
    `and this run did not produce it again. Produce it again in the same run as this ` +
    `stack: for an access key, change its Serial property and deploy both stacks together ` +
    `(${cdkdRemedy('cdkd deploy', '--all')}). The old key is then deleted, so everything ` +
    `that uses it must switch to the new one.`
  );
}

/** Every `Fn::ImportValue` / `Fn::GetStackOutput` node not under `Fn::If`. */
function crossStackReadsOutsideIf(node: unknown): unknown[] {
  const out: unknown[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      const [name] = entries[0]!;
      if (name === 'Fn::If') return;
      if (name === 'Fn::ImportValue' || name === 'Fn::GetStackOutput') {
        out.push(value);
        return;
      }
    }
    for (const [, child] of entries) walk(child);
  };
  walk(node);
  return out;
}
