import {
  type MovedGrantsInput,
  MovedReads,
  readsNoEchoParameter,
  type SettledRead,
} from '../../../analyzer/moved-grants.js';
import { type MovedInputs, namesCondition } from '../../../analyzer/cross-stack-preview.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { valueHoldsSecret } from '../../../analyzer/security-diff.js';
import type { StackDiffResult } from './types.js';

interface PermissionReadsInput extends Pick<
  MovedGrantsInput,
  'changes' | 'records' | 'template' | 'resolve'
> {
  plannedOutputs: Readonly<Record<string, unknown>>;
  movedInputs: MovedInputs | undefined;
  fromParent: ((name: string) => Promise<SettledRead>) | undefined;
  noEcho: ReadonlySet<string>;
  mask: (text: string) => string;
  readsSecret: (value: unknown) => boolean;
}

/** What the permission check and the parent's own check read of the values this deploy moves. */
export function movedPermissionReads(args: PermissionReadsInput): Pick<
  StackDiffResult,
  'settledOutput' | 'settledValue' | 'noteNestedOutputs'
> & {
  movedGrants: MovedGrantsInput;
} {
  const { changes, records, template, resolve, plannedOutputs, movedInputs } = args;
  const nestedOutputsOf = new Map<string, StackDiffResult['settledOutput']>();
  const movedGrants: MovedGrantsInput = {
    changes,
    records,
    template,
    resolve,
    holdsSecret: secretToParent(args),
    ...(movedInputs && {
      movedInput: settledInputs({ ...args, moved: movedInputs.parameters }),
      readsUnknownCondition: (value) => namesCondition(value, movedInputs.conditions),
    }),
    nestedOutput: async (logicalId, output) => nestedOutputsOf.get(logicalId)?.(output),
  };
  const reads = new MovedReads(movedGrants);
  return {
    movedGrants,
    noteNestedOutputs: (logicalId, output) => {
      nestedOutputsOf.set(logicalId, output);
    },
    settledOutput: async (name) => {
      const output = template.Outputs?.[name] as { Value?: unknown } | undefined;
      if (output === undefined) return { kind: 'unknown' };
      return reads.valueOf(output.Value, () => Promise.resolve(plannedOutputs[name]));
    },
    settledValue: (raw) => reads.valueOf(raw, () => resolve(structuredClone(raw), records)),
  };
}

/** Whether a value must not reach the parent, whose table cannot mask this stack's secrets. */
function secretToParent(args: {
  template: CloudFormationTemplate;
  noEcho: ReadonlySet<string>;
  mask: (text: string) => string;
  readsSecret: (value: unknown) => boolean;
}): (raw: unknown, value: unknown) => boolean {
  return (raw, value) =>
    readsNoEchoParameter(args.template, raw, args.noEcho) ||
    args.readsSecret(raw) ||
    valueHoldsSecret(value, args.mask);
}

/** The parameters the parent moves, each as its declared type binds the value. */
function settledInputs(args: {
  template: CloudFormationTemplate;
  moved: ReadonlySet<string>;
  fromParent: ((name: string) => Promise<SettledRead>) | undefined;
  noEcho: ReadonlySet<string>;
}): (name: string) => Promise<SettledRead> | undefined {
  const { template, moved, fromParent, noEcho } = args;
  return (name) => {
    if (!moved.has(name)) return undefined;
    if (noEcho.has(name)) return Promise.resolve({ kind: 'hidden' });
    if (fromParent === undefined) return Promise.resolve({ kind: 'unknown' });
    return fromParent(name).then((read) =>
      read.kind === 'known' ? boundAs(template.Parameters?.[name]?.Type, read.value) : read
    );
  };
}

function boundAs(type: unknown, value: unknown): SettledRead {
  if (typeof value !== 'string' && typeof value !== 'number') return { kind: 'unknown' };
  if (type === 'String' || type === 'Number') return { kind: 'known', value: String(value) };
  if (type === 'CommaDelimitedList') {
    return {
      kind: 'known',
      value: String(value)
        .split(',')
        .map((item) => item.trim()),
    };
  }
  return { kind: 'unknown' };
}

/** `moved` without the parameters whose new value is given. */
export function withoutInputs(
  moved: MovedInputs,
  given: Readonly<Record<string, unknown>> | undefined
): MovedInputs {
  if (given === undefined) return moved;
  return {
    ...moved,
    parameters: new Set([...moved.parameters].filter((name) => !Object.hasOwn(given, name))),
  };
}
