import { dynamicReferenceTokens } from '../../../deployment/secret-redaction.js';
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
  /** Each name a custom resource passes to `putParameter`, split at its computed values. */
  readonly computedCustomNames: string[][];
}

const CUSTOM_WRITER_TYPES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::CustomResource',
  'AWS::Lambda::Function',
]);

function scanTemplates(templates: Iterable<CloudFormationTemplate>): SsmMentions {
  const writers: string[] = [];
  const resources: string[] = [];
  let computedName = false;
  const computedCustomNames: string[][] = [];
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
        if (/putParameter/i.test(text)) {
          computedCustomNames.push(...computedPutParameterNames(resource.Properties));
        }
      }
    }
  }
  return { writers, resources, computedName, computedCustomNames };
}

/** Stands for a computed value: a noncharacter, so no template text holds it. */
const COMPUTED = '\uffff';

/** An `AwsCustomResource` holds its call as JSON text, joined around each computed value. */
function* computedPutParameterNames(
  properties: Record<string, unknown> | undefined
): Generator<string[]> {
  // `Delete` never runs before a reader of the same deploy.
  for (const value of [properties?.['Create'], properties?.['Update']]) {
    const call = renderComputed(value);
    if (!/"action":"putParameter(?:Command)?"/i.test(call)) continue;
    for (const [, text = ''] of call.matchAll(/"Name":"([^"]*)"/g)) {
      let name = text.replaceAll('PHYSICAL:RESOURCEID:', COMPUTED);
      for (const token of dynamicReferenceTokens(name)) name = name.replace(token, COMPUTED);
      yield name.split(COMPUTED);
    }
  }
}

function renderComputed(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return COMPUTED;
  const { 'Fn::Join': join, 'Fn::Sub': sub } = value as Record<string, unknown>;
  if (Array.isArray(join) && typeof join[0] === 'string' && Array.isArray(join[1])) {
    return join[1].map(renderComputed).join(join[0]);
  }
  const [text, variables] = (Array.isArray(sub) ? sub : [sub]) as [unknown, unknown?];
  if (typeof text !== 'string') return COMPUTED;
  const bound = new Map(Object.entries(variables ?? {}));
  return text.replace(/\$\{([^!}][^}]*)\}/g, (_match, name: string) =>
    renderComputed(bound.get(name))
  );
}

/** A wildcard match in linear time: a regular expression could backtrack between the parts. */
function canResolveTo(parts: readonly string[], name: string): boolean {
  if (parts.length === 1) return parts[0] === name;
  const first = parts[0] ?? '';
  const last = parts.at(-1) ?? '';
  const end = name.length - last.length;
  if (first.length > end || !name.startsWith(first) || !name.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found === -1) return false;
    at = found + part.length;
  }
  return at <= end;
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
    // SSM treats `x` and `/x` as one parameter, and an ARN spells both the same way.
    const spellings = /^\/?[^/]+$/.test(name)
      ? [name.replace(/^\//, ''), `/${name.replace(/^\//, '')}`]
      : [name];
    if (
      found.computedCustomNames.some((computed) => spellings.some((s) => canResolveTo(computed, s)))
    ) {
      return true;
    }
    // A bare word is too common to look for outside a writer.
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
