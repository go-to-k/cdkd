import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { isCreateOnlyCredentialAttribute } from '../provisioning/create-only-credential-attributes.js';
import {
  NESTED_OUTPUT_PREFIX,
  NESTED_STACK_TYPE,
  isPlainObject,
  type ChildTemplateLoader,
} from './masked-property-fingerprints/input-walk.js';
import { eachAttributeRead } from './nested-output-reads.js';
import type { NestedRecordReader } from './nested-ssm-name-check.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
import { propertyNamedBy } from './secret-redaction/repeated-property.js';

/** Whether running the nested stack `row` again gives the value its record holds as `***`. */
export type NestedOutputSupply = (row: string, attribute: string) => Promise<boolean>;

interface Level {
  stackName: string;
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  loader: ChildTemplateLoader | undefined;
  /** Set on the outermost level only: the changes of a level below are not known yet. */
  changes?: ReadonlyMap<string, ResourceChange> | undefined;
  chain: readonly string[];
}

const CROSS_STACK_READS = ['Fn::ImportValue', 'Fn::GetStackOutput'];

function readsAnotherStack(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsAnotherStack);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(
    ([key, child]) => CROSS_STACK_READS.includes(key) || readsAnotherStack(child)
  );
}

function recordedAttribute(record: ResourceState, attribute: string): unknown {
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
}): NestedOutputSupply {
  const answers = new Map<string, Promise<boolean>>();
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

  const expression = async (value: unknown, level: Level): Promise<boolean> => {
    if (readsAnotherStack(value)) return false;
    const reads: Array<[string, string | undefined]> = [];
    eachAttributeRead(value, (target, attribute) => reads.push([target, attribute]));
    for (const [target, attribute] of reads) {
      if (!(await read(target, attribute, level))) return false;
    }
    return true;
  };

  const read = async (
    target: string,
    attribute: string | undefined,
    level: Level
  ): Promise<boolean> => {
    const record = Object.hasOwn(level.resources, target) ? level.resources[target] : undefined;
    const change = level.changes?.get(target);
    if (record === undefined || change?.changeType === 'CREATE') return true;
    if (attribute === undefined) return !holdsMaskLeaf(record.attributes);
    if (isCreateOnlyCredentialAttribute(record.resourceType, attribute)) return false;
    if (!holdsMaskLeaf(recordedAttribute(record, attribute))) return true;
    if (record.resourceType === NESTED_STACK_TYPE) return output(target, attribute, level);
    if (change?.changeType === 'UPDATE' && (change.propertyChanges?.length ?? 0) > 0) return true;
    if (
      record.resourceType === 'AWS::CloudFormation::CustomResource' ||
      record.resourceType.startsWith('Custom::')
    ) {
      return false;
    }
    const property = propertyNamedBy(level.template.Resources?.[target]?.Properties, attribute);
    return property !== undefined && expression(property.value, level);
  };

  const output = (row: string, attribute: string, level: Level): Promise<boolean> => {
    const key = JSON.stringify([level.stackName, row, attribute]);
    let answer = answers.get(key);
    if (answer === undefined) {
      answer = (async () => {
        if (!attribute.startsWith(NESTED_OUTPUT_PREFIX)) return false;
        const parameters = level.template.Resources?.[row]?.Properties?.['Parameters'];
        if (!(await expression(parameters, level))) return false;
        const child = await childOf(row, level);
        const outputs: unknown = child?.template.Outputs;
        const name = attribute.slice(NESTED_OUTPUT_PREFIX.length);
        if (child === undefined || !isPlainObject(outputs) || !Object.hasOwn(outputs, name)) {
          return false;
        }
        const declared = outputs[name];
        return isPlainObject(declared) && expression(declared['Value'], child);
      })();
      answers.set(key, answer);
    }
    return answer;
  };

  const top: Level = { ...args, chain: [] };
  return (row, attribute) => output(row, attribute, top);
}
