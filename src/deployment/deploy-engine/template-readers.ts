import { TemplateParser } from '../../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { eachAttributeRead } from '../nested-output-reads.js';

interface Readers {
  resources: ReadonlyMap<string, readonly string[]>;
  outputs: ReadonlyMap<string, readonly string[]>;
}

const NONE: readonly string[] = [];
const readersOf = new WeakMap<object, Readers>();

function indexOf(items: Readonly<Record<string, unknown>>): Map<string, string[]> {
  const parser = new TemplateParser();
  const readers = new Map<string, string[]>();
  for (const [name, item] of Object.entries(items)) {
    const targets = parser.extractReferences(item);
    eachAttributeRead(item, (target) => targets.add(target));
    for (const target of targets) {
      const found = readers.get(target);
      if (found === undefined) readers.set(target, [name]);
      else found.push(name);
    }
  }
  return readers;
}

/** Built once per template: a deploy asks after each resource, and most have no reader. */
function readersIn(template: CloudFormationTemplate): Readers {
  let readers = readersOf.get(template);
  if (readers === undefined) {
    readers = {
      resources: indexOf(template.Resources ?? {}),
      outputs: indexOf(template.Outputs ?? {}),
    };
    readersOf.set(template, readers);
  }
  return readers;
}

/** The resources of the template that read `logicalId`, in any arm of a condition. */
export const resourcesReading = (
  template: CloudFormationTemplate,
  logicalId: string
): readonly string[] => readersIn(template).resources.get(logicalId) ?? NONE;

export const outputsReading = (
  template: CloudFormationTemplate,
  logicalId: string
): readonly string[] => readersIn(template).outputs.get(logicalId) ?? NONE;
