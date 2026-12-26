import type { ChildStack } from '../analyzer/moved-grants.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState, StackState } from '../types/state.js';
import type { ChildTemplateLoader } from './masked-property-fingerprints.js';

/** A stack's nested stacks, as their records hold them now, for the `broadening` check. */
export function childStacksOf(args: {
  stackName: string;
  childTemplate: ChildTemplateLoader | undefined;
  readRecord: (stackName: string) => Promise<StackState | undefined>;
  resolve: (
    value: unknown,
    over: { resources: Record<string, ResourceState>; template: CloudFormationTemplate }
  ) => Promise<unknown>;
}): ChildStack['child'] {
  const { stackName, childTemplate, readRecord, resolve } = args;
  const held = new Map<string, Promise<ChildStack | undefined>>();
  const load = async (logicalId: string): Promise<ChildStack | undefined> => {
    const nested = childTemplate?.(logicalId);
    if (nested === undefined) return undefined;
    const name = `${stackName}~${logicalId}`;
    const resources = (await readRecord(name).catch(() => undefined))?.resources;
    if (resources === undefined) return undefined;
    return {
      template: nested.template,
      records: resources,
      resolve: (value) => resolve(value, { resources, template: nested.template }),
      child: childStacksOf({ ...args, stackName: name, childTemplate: nested.childTemplate }),
    };
  };
  return (logicalId) => {
    const read = held.get(logicalId) ?? load(logicalId);
    held.set(logicalId, read);
    return read;
  };
}
