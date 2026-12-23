import type { CloudFormationTemplate } from '../types/resource.js';
import { displayIdent } from '../utils/display-safe.js';
import { isListParameterType, ssmResolvedValueType } from '../utils/parameter-types.js';
import { declaresNoEcho } from '../deployment/noecho-declared.js';

function parameterRef(name: unknown): string | undefined {
  if (name === null || typeof name !== 'object' || Array.isArray(name)) return undefined;
  const ref = (name as Record<string, unknown>)['Ref'];
  return typeof ref === 'string' && Object.keys(name).length === 1 ? ref : undefined;
}

/** Calls `visit` for every `Fn::GetAtt` whose attribute name is not a string. */
export function visitComputedGetAtts(
  value: unknown,
  visit: (ownerId: string, name: unknown) => void
): void {
  if (value === null || typeof value !== 'object') return;
  const getAtt = (value as Record<string, unknown>)['Fn::GetAtt'];
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string' && typeof getAtt[1] !== 'string') {
    visit(getAtt[0], getAtt[1]);
  }
  for (const item of Object.values(value)) visitComputedGetAtts(item, visit);
}

/**
 * The parameter an attribute name refers to, when a plan may use its value. Not a NoEcho one: the
 * plan would then depend on a value it must not show.
 */
export function plannableNameParameter(
  name: unknown,
  template: CloudFormationTemplate,
  withheld: ReadonlySet<string> | undefined
): string | undefined {
  const parameter = parameterRef(name);
  if (parameter === undefined || withheld?.has(parameter) === true) return undefined;
  if (!Object.hasOwn(template.Parameters ?? {}, parameter)) return undefined;
  return declaresNoEcho(template.Parameters?.[parameter]) ? undefined : parameter;
}

/** One message per resource read through an attribute name in a form that is not allowed. */
export function invalidGetAttAttributeNames(template: CloudFormationTemplate): string[] {
  const owners = new Set<string>();
  const check = (ownerId: string, name: unknown): void => {
    const ref = parameterRef(name);
    const type =
      ref !== undefined && Object.hasOwn(template.Parameters ?? {}, ref)
        ? template.Parameters?.[ref]?.Type
        : undefined;
    const rejected =
      ref === undefined
        ? name !== null && typeof name === 'object'
        : Object.hasOwn(template.Resources ?? {}, ref) ||
          (typeof type === 'string' && isListParameterType(ssmResolvedValueType(type) ?? type));
    if (rejected) owners.add(ownerId);
  };
  visitComputedGetAtts(template.Resources, check);
  visitComputedGetAtts(template.Outputs, check);
  // cfn-verdict: getatt-attribute-name-form
  return [...owners].map(
    (ownerId) =>
      `The attribute name in a Fn::GetAtt of ${displayIdent(ownerId)} must be a string or a Ref to a ` +
      `non-list parameter; CloudFormation rejects any other form. Write the attribute name as a ` +
      `literal, or pass it through a String parameter.`
  );
}
