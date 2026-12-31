import type { CloudFormationTemplate } from '../types/resource.js';

export interface NamedStack {
  template: unknown;
  /** The parameters added to stand for a pseudo parameter only the deploy knows. */
  parameters: ReadonlyArray<{ name: string; ref: string }>;
  restore(expanded: CloudFormationTemplate): CloudFormationTemplate;
}

const NAME = 'AWS::StackName';
const ID = 'AWS::StackId';

/**
 * Rewrites each read of the stack's name and ID, so that no macro meets the temporary stack's:
 * a known name goes in as it is, the rest as a `NoEcho` parameter, which
 * `AWS::LanguageExtensions` leaves to the deploy.
 */
export function nameStack(
  template: unknown,
  stackName: string | undefined,
  token: string
): NamedStack {
  const source = template as Record<string, unknown>;
  const { Parameters: declared, ...body } = source;
  const text = JSON.stringify(body);
  const parameters = [
    ...(stackName === undefined && text.includes(NAME)
      ? [{ name: `CdkdStackName${token}`, ref: NAME }]
      : []),
    ...(text.includes(ID) ? [{ name: `CdkdStackId${token}`, ref: ID }] : []),
  ];
  const standFor = (ref: string): string | undefined => parameters.find((p) => p.ref === ref)?.name;

  const rewrite = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (node === null || typeof node !== 'object') return node;
    const entries = Object.entries(node);
    if (entries.length === 1) {
      const [key, value] = entries[0]!;
      if (key === 'Ref' && value === NAME && stackName !== undefined) return stackName;
      if (key === 'Ref' && typeof value === 'string') return { Ref: standFor(value) ?? value };
      if (key === 'Fn::Sub') {
        const [first, ...vars]: unknown[] = Array.isArray(value) ? value : [value];
        const sub =
          typeof first !== 'string'
            ? first
            : first.replace(/\$\{\s*(AWS::Stack(?:Name|Id))\s*\}/g, (whole, ref: string) => {
                if (ref === NAME && stackName !== undefined) return stackName;
                const name = standFor(ref);
                return name === undefined ? whole : `\${${name}}`;
              });
        return { [key]: Array.isArray(value) ? [sub, ...vars.map(rewrite)] : sub };
      }
    }
    return Object.fromEntries(entries.map(([key, value]) => [key, rewrite(value)]));
  };

  return {
    template: {
      ...(rewrite(body) as object),
      ...((declared !== undefined || parameters.length > 0) && {
        Parameters: {
          ...(declared as object | undefined),
          ...Object.fromEntries(
            parameters.map(({ name }) => [name, { Type: 'String', NoEcho: true }])
          ),
        },
      }),
    },
    parameters,
    restore: (expanded) => {
      const { Parameters: kept, ...rest } = expanded as unknown as Record<string, unknown>;
      let out = JSON.stringify(rest);
      for (const { name, ref } of parameters) out = out.replaceAll(name, ref);
      return {
        ...(JSON.parse(out) as object),
        ...(kept !== undefined && { Parameters: kept }),
      } as CloudFormationTemplate;
    },
  };
}
