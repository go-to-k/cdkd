import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import type { RedactedAttributeRead } from './intrinsic-resolver/context/refusals.js';
import { isCreateOnlyCredentialAttribute } from '../provisioning/create-only-credential-attributes.js';
import {
  NESTED_OUTPUT_PREFIX,
  NESTED_STACK_TYPE,
  isPlainObject,
  subPlaceholders,
  type ChildTemplateLoader,
} from './masked-property-fingerprints/input-walk.js';
import { eachAttributeRead } from './nested-output-reads.js';
import { takenFnIfArms } from './recreate-target-readers.js';
import type { NestedRecordReader } from './nested-ssm-name-check.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
import { propertyNamedBy } from './secret-redaction/repeated-property.js';

/**
 * Whether running the nested stack `row` again gives the value its record holds as `***`. `'text'`:
 * it cannot run, but the references the output is built of give the value.
 */
export interface NestedOutputSupply {
  (row: string, attribute: string): Promise<boolean | 'text'>;
  /** Whether what no run gives of any resource is a credential AWS returns only once. */
  readonly isCredential?: (target: string, attribute: string) => Promise<boolean>;
}

type Supplied = true | 'credential' | 'other';

interface Level {
  stackName: string;
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  loader: ChildTemplateLoader | undefined;
  /** Set on the outermost level only: the changes of a level below are not known yet. */
  changes?: ReadonlyMap<string, ResourceChange> | undefined;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  chain: readonly string[];
}

const CROSS_STACK_READS = ['Fn::ImportValue', 'Fn::GetStackOutput'];

function crossStackReadsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(crossStackReadsOf);
  if (!isPlainObject(value)) return [];
  if (Object.keys(value).some((key) => CROSS_STACK_READS.includes(key))) return [value];
  return Object.values(value).flatMap(crossStackReadsOf);
}

const SAME_IN_EVERY_STACK = new Set([
  'AWS::AccountId',
  'AWS::Partition',
  'AWS::Region',
  'AWS::URLSuffix',
]);

/** Whether `value` names something of its own stack, such as a parameter. */
function readsItsOwnStack(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsItsOwnStack);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([key, operand]) => {
    if (key === 'Ref') return !SAME_IN_EVERY_STACK.has(String(operand));
    if (key === 'Fn::GetAtt' || key === 'Fn::If' || key === 'Fn::FindInMap') return true;
    if (key === 'Fn::Sub') {
      const text = Array.isArray(operand) ? (operand[0] as unknown) : operand;
      if (typeof text !== 'string') return true;
      if (subPlaceholders(text).some((name) => !SAME_IN_EVERY_STACK.has(name))) return true;
    }
    return readsItsOwnStack(operand);
  });
}

/** Whether another stack still gives the value `node` reads, not only its mask. */
export function crossStackSupply(
  resolve: (node: unknown, reads: RedactedAttributeRead[]) => Promise<unknown>
): (node: unknown) => Promise<boolean> {
  return async (node) => {
    const reads: RedactedAttributeRead[] = [];
    try {
      return !holdsMaskLeaf(await resolve(node, reads)) && reads.length === 0;
    } catch {
      // The run that needs it reports why.
      return true;
    }
  };
}

export function recordedAttribute(record: ResourceState, attribute: string): unknown {
  const attributes: unknown = record.attributes;
  if (!isPlainObject(attributes)) return undefined;
  for (const name of [attribute, attribute.split('.')[0]!]) {
    if (Object.hasOwn(attributes, name)) return attributes[name];
  }
  return undefined;
}

/**
 * Reads templates and, for each nested stack asked about, its record. A value AWS or a custom
 * resource returned once is not supplied; one built from a reference or a parameter is.
 */
export function nestedOutputSupply(args: {
  stackName: string;
  region: string;
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  loader: ChildTemplateLoader | undefined;
  readRecord: NestedRecordReader;
  changes?: ReadonlyMap<string, ResourceChange> | undefined;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  /** Asked for a read of another stack; without it such a read counts as not supplied. */
  crossStack?: ((node: unknown) => Promise<boolean>) | undefined;
  /** What an output of an unchanged nested stack resolves from without a run of it. */
  referenceText?: ((row: string, attribute: string) => unknown) | undefined;
}): NestedOutputSupply {
  const answers = new Map<string, Promise<Supplied>>();
  const children = new Map<string, Promise<Level | undefined>>();

  const childOf = (row: string, level: Level): Promise<Level | undefined> => {
    const stackName = `${level.stackName}~${row}`;
    let child = children.get(stackName);
    if (child === undefined) {
      child = (async (): Promise<Level | undefined> => {
        try {
          const loaded = level.loader?.(row);
          if (loaded === undefined || level.chain.includes(loaded.identity)) return undefined;
          const state = await args.readRecord(stackName, args.region);
          if (!isPlainObject(state?.resources)) return undefined;
          return {
            stackName,
            template: loaded.template,
            resources: state.resources as Record<string, ResourceState>,
            loader: loaded.childTemplate,
            chain: [...level.chain, loaded.identity],
          };
        } catch {
          return undefined;
        }
      })();
      children.set(stackName, child);
    }
    return child;
  };

  const expression = async (written: unknown, level: Level): Promise<Supplied> => {
    const value = takenFnIfArms(written, level.conditions ?? {});
    for (const node of crossStackReadsOf(value)) {
      if (args.crossStack === undefined) return 'other';
      // Only the nested stack itself can tell which export such a name means.
      if (level.chain.length > 0 && readsItsOwnStack(node)) continue;
      if (!(await args.crossStack(node))) return 'other';
    }
    const reads: Array<[string, string | undefined]> = [];
    eachAttributeRead(value, (target, attribute) => reads.push([target, attribute]));
    for (const [target, attribute] of reads) {
      const supplied = await read(target, attribute, level);
      if (supplied !== true) return supplied;
    }
    return true;
  };

  const read = async (
    target: string,
    attribute: string | undefined,
    level: Level
  ): Promise<Supplied> => {
    const record = Object.hasOwn(level.resources, target) ? level.resources[target] : undefined;
    const change = level.changes?.get(target);
    if (record === undefined || change?.changeType === 'CREATE') return true;
    if (attribute === undefined) return holdsMaskLeaf(record.attributes) ? 'other' : true;
    if (isCreateOnlyCredentialAttribute(record.resourceType, attribute)) return 'credential';
    if (!holdsMaskLeaf(recordedAttribute(record, attribute))) return true;
    if (record.resourceType === NESTED_STACK_TYPE) return output(target, attribute, level);
    if (change?.changeType === 'UPDATE' && (change.propertyChanges?.length ?? 0) > 0) return true;
    if (
      record.resourceType === 'AWS::CloudFormation::CustomResource' ||
      record.resourceType.startsWith('Custom::')
    ) {
      return 'other';
    }
    const property = propertyNamedBy(level.template.Resources?.[target]?.Properties, attribute);
    return property === undefined ? 'other' : expression(property.value, level);
  };

  const output = (row: string, attribute: string, level: Level): Promise<Supplied> => {
    const key = JSON.stringify([level.stackName, row, attribute]);
    let answer = answers.get(key);
    if (answer === undefined) {
      answer = (async (): Promise<Supplied> => {
        if (!attribute.startsWith(NESTED_OUTPUT_PREFIX)) return 'other';
        const parameters = level.template.Resources?.[row]?.Properties?.['Parameters'];
        const given = await expression(parameters, level);
        if (given !== true) return given;
        const child = await childOf(row, level);
        const outputs: unknown = child?.template.Outputs;
        const name = attribute.slice(NESTED_OUTPUT_PREFIX.length);
        if (child === undefined || !isPlainObject(outputs) || !Object.hasOwn(outputs, name)) {
          return 'other';
        }
        const declared = outputs[name];
        return isPlainObject(declared) ? expression(declared['Value'], child) : 'other';
      })();
      answers.set(key, answer);
    }
    return answer;
  };

  const top: Level = { ...args, chain: [] };
  const supply = async (row: string, attribute: string): Promise<boolean | 'text'> => {
    if ((await output(row, attribute, top)) === true) return true;
    const change = args.changes?.get(row);
    const unchanged = change === undefined || change.changeType === 'NO_CHANGE';
    return unchanged && args.referenceText?.(row, attribute) !== undefined ? 'text' : false;
  };
  return Object.assign(supply, {
    isCredential: async (target: string, attribute: string) =>
      (await read(target, attribute, top)) === 'credential',
  });
}
