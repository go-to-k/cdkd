import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import type { ChildTemplateLoader } from './masked-property-fingerprints.js';
import { declaresNoEcho } from './noecho-declared.js';
import { numberRespellingsOf, type NumberSpellings } from './number-spelling-refusal.js';

/** What a nested stack's parameter may be given. */
export interface GivenTexts {
  readonly texts: readonly string[];
  /** Whether only a deploy knows the rest. */
  readonly open: boolean;
}

/** Each text a value may bring: its literals, and what the parameters it reads were given. */
function textsIn(node: unknown, above: ReadonlyMap<string, GivenTexts>): GivenTexts {
  if (typeof node === 'string' || typeof node === 'number') {
    return { texts: String(node).split(','), open: false };
  }
  if (typeof node !== 'object' || node === null) return { texts: [], open: false };
  const ref = (node as { Ref?: unknown }).Ref;
  if (ref === 'AWS::NoValue') return { texts: [], open: false };
  if (ref !== undefined) return above.get(String(ref)) ?? { texts: [], open: true };
  const arms = (node as { 'Fn::If'?: unknown })['Fn::If'];
  if (Array.isArray(arms)) return textsIn(arms.slice(1), above);
  const parts = Object.values(node).map((value) => textsIn(value, above));
  return {
    texts: parts.flatMap(({ texts }) => texts),
    open: !Array.isArray(node) || parts.some(({ open }) => open),
  };
}

export function givenParameterTexts(
  template: CloudFormationTemplate,
  passed: Readonly<Record<string, unknown>>,
  /** The same for the stack that passes them. */
  above: ReadonlyMap<string, GivenTexts> = new Map()
): Map<string, GivenTexts> {
  return new Map(
    Object.entries(template.Parameters ?? {}).map(([name, definition]) => {
      const fallback = (definition as { Default?: unknown } | null)?.Default;
      if (!Object.hasOwn(passed, name)) return [name, textsIn(fallback, above)];
      // A dropped `AWS::NoValue` leaves the default.
      const dropped = JSON.stringify(passed[name])?.includes('"AWS::NoValue"') === true;
      return [name, textsIn(dropped ? [passed[name], fallback] : passed[name], above)];
    })
  );
}

/**
 * `spellings` with those of the Number parameters declared below: an output of a nested stack
 * brings their text into this stack. They are read on first use: only a replacement needs them.
 */
export function withChildSpellings(
  spellings: NumberSpellings,
  template: CloudFormationTemplate,
  loader: ChildTemplateLoader | undefined,
  /** The rows recorded for this stack's nested stacks: they hold the texts it passed. */
  records: Readonly<Record<string, ResourceState>>
): NumberSpellings {
  if (loader === undefined) return spellings;
  // A deploy puts each row it writes into the same bag.
  const recorded = { ...records };
  const texts = new Map<string, string>();
  const walk = (
    parent: CloudFormationTemplate,
    load: ChildTemplateLoader,
    chain: ReadonlySet<string>,
    above: ReadonlyMap<string, GivenTexts>,
    /** The outputs of `parent` that the stack above it reads. */
    outputs: unknown,
    rows?: Readonly<Record<string, ResourceState>>
  ): void => {
    const readers = JSON.stringify([parent.Resources, outputs]);
    const outputsRead = new Set([...readers.matchAll(/Outputs\.([A-Za-z0-9]+)/g)].map((m) => m[1]));
    for (const [logicalId, resource] of Object.entries(parent.Resources ?? {})) {
      if (resource?.Type !== 'AWS::CloudFormation::Stack') continue;
      const child = load(logicalId);
      if (child === undefined || chain.has(child.identity)) continue;
      const row = rows && Object.hasOwn(rows, logicalId) ? rows[logicalId] : undefined;
      const passed = {
        ...(resource.Properties?.['Parameters'] as Record<string, unknown> | undefined),
        ...(row?.properties?.['Parameters'] as Record<string, unknown> | undefined),
      };
      const given = givenParameterTexts(child.template, passed, above);
      const read = Object.entries(child.template.Outputs ?? {}).flatMap(([name, output]) =>
        outputsRead.has(name) ? [output] : []
      );
      const published = JSON.stringify(read);
      for (const [name, definition] of Object.entries(child.template.Parameters ?? {})) {
        const { Type } = (definition ?? {}) as { Type?: unknown };
        if ((Type !== 'Number' && Type !== 'List<Number>') || declaresNoEcho(definition)) continue;
        if (!published.includes(`"Ref":"${name}"`) && !published.includes(`\${${name}}`)) continue;
        for (const item of given.get(name)?.texts ?? []) {
          const text = item.trim();
          if (text !== '' && Number.isFinite(Number(text))) texts.set(text, text);
        }
      }
      walk(child.template, child.childTemplate, new Set(chain).add(child.identity), given, read);
    }
  };
  const combined = (): ReadonlyMap<string, string> => {
    walk(
      template,
      loader,
      new Set(),
      givenParameterTexts(template, {}),
      template.Outputs,
      recorded
    );
    return new Map([...numberRespellingsOf(texts), ...spellings.respellings]);
  };
  let respellings: ReadonlyMap<string, string> | undefined;
  return {
    readers: spellings.readers,
    own: spellings.respellings,
    get respellings() {
      return (respellings ??= combined());
    },
  };
}
