import type { CloudFormationTemplate } from '../../../types/resource.js';
import { withDependencyStacks } from '../deploy/dependency-closure.js';
import { indexNestedChildTemplates, readNestedTemplate } from './nested-template.js';

/** Whether something this run deploys before the stack binds may create or change the SSM path. */
export type MayWriteSsm = (path: string) => boolean;

export const SSM_VALUE_PARAMETER_PREFIX = 'AWS::SSM::Parameter::Value<';

interface SsmMentions {
  /** What can write a parameter: SSM parameters, custom resources and the code behind them. */
  readonly writers: string[];
  readonly resources: string[];
  readonly computedName: boolean;
}

const CUSTOM_WRITER_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::CustomResource',
  'AWS::Lambda::Function',
]);

function scanTemplates(templates: Iterable<CloudFormationTemplate>): SsmMentions {
  const writers: string[] = [];
  const resources: string[] = [];
  let computedName = false;
  for (const template of templates) {
    for (const resource of Object.values(template.Resources ?? {})) {
      const text = JSON.stringify(resource) ?? '';
      resources.push(text);
      const type = String(resource?.Type);
      if (type === 'AWS::SSM::Parameter') {
        const name = resource.Properties?.['Name'];
        computedName ||= typeof name === 'object' && name !== null;
        writers.push(JSON.stringify(name) ?? '');
      } else if (type.startsWith('Custom::') || CUSTOM_WRITER_TYPES.has(type)) {
        writers.push(text);
      }
    }
  }
  return { writers, resources, computedName };
}

/**
 * Over-approximates: any mention of the path in a resource counts, since the code behind a custom
 * resource can write a parameter too, and so does a parameter whose name is computed.
 */
export function templatesMayWriteSsm(load: () => Iterable<CloudFormationTemplate>): MayWriteSsm {
  let found: SsmMentions | undefined;
  return (path) => {
    try {
      found ??= scanTemplates(load());
    } catch {
      return true;
    }
    if (found.computedName) return true;
    const name = (
      path.startsWith('arn:') ? path.slice(path.indexOf(':parameter/') + 10) : path
    ).replace(/:[^:/]+$/, '');
    const asSpelled = mentionOf(name);
    if (found.resources.some((text) => asSpelled.test(text))) return true;
    // SSM treats `x` and `/x` as one parameter, and an ARN spells both the same way. A bare word
    // is too common to look for outside a writer.
    if (!/^\/[^/]+$/.test(name)) return false;
    const bare = mentionOf(name.slice(1));
    return found.writers.some((text) => bare.test(text));
  };
}

function mentionOf(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = name.startsWith('/') ? '' : '(?<![\\w.-])';
  return new RegExp(`${start}${escaped}(?![\\w.-])`);
}

/** Every template under these nested rows, without the rows in `except`. */
export function* nestedTemplatesUnder(
  nestedTemplates: Readonly<Record<string, string>>,
  except?: string
): Generator<CloudFormationTemplate> {
  const seen = new Set<string>();
  const pending = Object.entries(nestedTemplates)
    .filter(([logicalId]) => logicalId !== except)
    .map(([, templatePath]) => templatePath);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const template = readNestedTemplate(next);
    yield template;
    pending.push(...Object.values(indexNestedChildTemplates(template, next)));
  }
}

type RunStack = Parameters<typeof withDependencyStacks>[0][number] & {
  template: CloudFormationTemplate;
  nestedTemplates?: Record<string, string> | undefined;
};

/** Per stack, whether another stack `cdkd deploy` of this selection includes may write a path. */
export function otherStacksMayWriteSsm<T extends RunStack>(
  selected: readonly T[],
  allStacks: readonly T[]
): (reader: T) => MayWriteSsm {
  let writers: Map<T, MayWriteSsm> | undefined;
  return (reader) => (path) => {
    writers ??= new Map(
      withDependencyStacks(selected, allStacks).map((stack) => [
        stack,
        templatesMayWriteSsm(() => [
          stack.template,
          ...nestedTemplatesUnder(stack.nestedTemplates ?? {}),
        ]),
      ])
    );
    return [...writers].some(([stack, mayWrite]) => stack !== reader && mayWrite(path));
  };
}
