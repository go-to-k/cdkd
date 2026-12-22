import type { CloudFormationTemplate } from '../types/resource.js';
import { displayIdent } from '../utils/display-safe.js';
import { isListParameterType } from '../utils/parameter-types.js';
import { valueMentionsDynamicReference } from '../deployment/secret-redaction/recorded-secrecy.js';

type AttributeName = { readonly logicalId: string; readonly name: unknown };

const writtenForms = new WeakMap<object, object>();

/** The template's own form of a bound read. State fingerprints hash it, so they must not move. */
export function getAttAsWritten<T>(value: T): T {
  return value !== null && typeof value === 'object'
    ? ((writtenForms.get(value) as T | undefined) ?? value)
    : value;
}

/** Calls `visit` on every array-form `Fn::GetAtt`; returns `value` itself when nothing changed. */
function mapGetAtts(value: unknown, visit: (read: AttributeName) => unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    let out: unknown[] = value;
    value.forEach((item, at) => {
      const next = mapGetAtts(item, visit);
      if (next === item) return;
      if (out === value) out = [...value];
      out[at] = next;
    });
    return out;
  }
  const source = value as Record<string, unknown>;
  const operand = source['Fn::GetAtt'];
  if (Array.isArray(operand) && operand.length === 2 && typeof operand[0] === 'string') {
    if (typeof operand[1] === 'string') return value;
    const name = visit({ logicalId: operand[0], name: operand[1] });
    if (name === operand[1]) return value;
    const bound = { ...source, 'Fn::GetAtt': [operand[0], name] };
    writtenForms.set(bound, value);
    return bound;
  }
  let out = source;
  for (const [key, item] of Object.entries(source)) {
    const next = mapGetAtts(item, visit);
    if (next === item) continue;
    if (out === source) out = { ...source };
    out[key] = next;
  }
  return out;
}

function parameterRef(name: unknown): string | undefined {
  if (name === null || typeof name !== 'object' || Array.isArray(name)) return undefined;
  const ref = (name as Record<string, unknown>)['Ref'];
  return typeof ref === 'string' && Object.keys(name).length === 1 ? ref : undefined;
}

/**
 * Writes the value of a parameter used as a `Fn::GetAtt` attribute name into the template, so
 * every reader (graph, diff, export check, redaction) sees a plain read. A NoEcho or withheld
 * parameter stays as it is: its value must not reach a plan or a log.
 */
export function bindGetAttAttributeNames(
  template: CloudFormationTemplate,
  parameterValues: Readonly<Record<string, unknown>> | undefined,
  withheld: ReadonlySet<string> = new Set()
): CloudFormationTemplate {
  if (parameterValues === undefined) return template;
  const bind = ({ name }: AttributeName): unknown => {
    const parameter = parameterRef(name);
    if (parameter === undefined || withheld.has(parameter)) return name;
    if (!Object.hasOwn(template.Parameters ?? {}, parameter)) return name;
    const noEcho = (template.Parameters?.[parameter] as { NoEcho?: unknown }).NoEcho;
    if (noEcho === true || noEcho === 'true') return name;
    const value = Object.hasOwn(parameterValues, parameter)
      ? parameterValues[parameter]
      : undefined;
    return typeof value === 'string' && value !== '' && !valueMentionsDynamicReference(value)
      ? value
      : name;
  };
  const Resources = mapGetAtts(template.Resources, bind) as CloudFormationTemplate['Resources'];
  const Outputs = mapGetAtts(template.Outputs, bind) as CloudFormationTemplate['Outputs'];
  if (Resources === template.Resources && Outputs === template.Outputs) return template;
  return { ...template, Resources, ...(Outputs !== undefined && { Outputs }) };
}

/** One message per attribute name CloudFormation rejects when it validates the template. */
export function invalidGetAttAttributeNames(template: CloudFormationTemplate): string[] {
  const owners = new Set<string>();
  const check = ({ logicalId, name }: AttributeName): unknown => {
    const ref = parameterRef(name);
    const type =
      ref !== undefined && Object.hasOwn(template.Parameters ?? {}, ref)
        ? template.Parameters?.[ref]?.Type
        : undefined;
    const rejected =
      ref === undefined
        ? name !== null && typeof name === 'object'
        : Object.hasOwn(template.Resources ?? {}, ref) ||
          (typeof type === 'string' && isListParameterType(type));
    if (rejected) owners.add(logicalId);
    return name;
  };
  mapGetAtts(template.Resources, check);
  mapGetAtts(template.Outputs, check);
  return [...owners].map(
    (logicalId) =>
      `The attribute name in a Fn::GetAtt of ${displayIdent(logicalId)} must be a string or a Ref to a ` +
      `non-list parameter; CloudFormation rejects any other form. Write the attribute name as a ` +
      `literal, or pass it through a String parameter.`
  );
}
