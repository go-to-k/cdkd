import type { CloudFormationTemplate } from '../../../types/resource.js';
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
    const needle = JSON.stringify(parameterNameOf(path)).slice(1, -1);
    return found.texts.some((text) => text.includes(needle));
  };
}

function parameterNameOf(path: string): string {
  const name = path.startsWith('arn:') ? path.slice(path.indexOf(':parameter/') + 10) : path;
  return name.replace(/:[^:/]+$/, '');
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
