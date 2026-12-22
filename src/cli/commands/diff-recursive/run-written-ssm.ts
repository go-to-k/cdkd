import type { CloudFormationTemplate } from '../../../types/resource.js';
import { withDependencyStacks } from '../deploy/dependency-closure.js';
import { indexNestedChildTemplates, readNestedTemplate } from './nested-template.js';

/** Whether something this run deploys before the stack binds may create or change the SSM path. */
export type MayWriteSsm = (path: string) => boolean;

export const SSM_VALUE_PARAMETER_PREFIX = 'AWS::SSM::Parameter::Value<';

/**
 * Over-approximates: any mention of the path in a resource counts, since a custom resource can
 * write a parameter too, and so does a parameter whose name is computed.
 */
export function templatesMayWriteSsm(load: () => Iterable<CloudFormationTemplate>): MayWriteSsm {
  let found: { texts: string[]; computedName: boolean } | undefined;
  const scan = (): { texts: string[]; computedName: boolean } => {
    const texts: string[] = [];
    let computedName = false;
    for (const template of load()) {
      const resources = template.Resources ?? {};
      texts.push(JSON.stringify(resources));
      computedName ||= Object.values(resources).some((resource) => {
        const name = resource?.Type === 'AWS::SSM::Parameter' && resource.Properties?.['Name'];
        return typeof name === 'object' && name !== null;
      });
    }
    return { texts, computedName };
  };
  return (path) => {
    try {
      found ??= scan();
    } catch {
      return true;
    }
    if (found.computedName) return true;
    const mentions = mentionOf(path);
    return found.texts.some((text) => mentions.test(text));
  };
}

/** SSM treats `x` and `/x` as one parameter, and an ARN spells both the same way. */
function mentionOf(path: string): RegExp {
  const name = (path.startsWith('arn:') ? path.slice(path.indexOf(':parameter/') + 10) : path)
    .replace(/:[^:/]+$/, '')
    .replace(/^\/(?=[^/]+$)/, '');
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
