import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { Padding } from '../../../deployment/untrimmed-bindings.js';
import type { ComputeStackDiffOptions } from './types.js';
import type { ResourceChange } from '../../../types/state.js';
import {
  changesAroundPadding,
  UNTRIMMED_COMPARISON_FAILED,
} from '../../../deployment/padded-comparison.js';
import { logger } from './logger.js';
import { givenNumberTexts } from '../../../deployment/scalar-spelling.js';

/** The whitespace around each value an untrimmed binding gives, its own and a parent's pass. */
export function macPaddingOf(
  own: ReadonlyMap<string, Padding> | undefined,
  passed: Readonly<Record<string, unknown>> | undefined,
  bound: Readonly<Record<string, unknown>> | undefined
): Map<string, Padding> {
  const out = new Map(own ?? []);
  for (const [name, given] of Object.entries(passed ?? {})) {
    const value = bound?.[name];
    if (typeof given !== 'string' || typeof value !== 'string' || value === '' || given === value)
      continue;
    const at = given.indexOf(value);
    if (at === -1) continue;
    const lead = given.slice(0, at);
    const trail = given.slice(at + value.length);
    if (!/[^\t\n\r ]/.test(lead + trail)) out.set(name, { lead, trail });
  }
  return out;
}

/** The values this stack's own parameters bound to. */
export const templateBound = (
  merged: Record<string, unknown> | undefined,
  template: CloudFormationTemplate
): Record<string, unknown> =>
  Object.fromEntries(
    Object.keys(template.Parameters ?? {})
      .filter((name) => merged !== undefined && Object.hasOwn(merged, name))
      .map((name) => [name, merged![name]])
  );

/** The names a parent passes untrimmed otherwise than today: those are bound again. */
export const passedOtherwise = (
  passed: Readonly<Record<string, unknown>> | undefined,
  given: Readonly<Record<string, unknown>> | undefined
): ReadonlySet<string> =>
  new Set(Object.keys(passed ?? {}).filter((name) => passed![name] !== given?.[name]));

/** The options as the records were loaded: no earlier or untrimmed run inside this one. */
export function asLoadedOf(options: ComputeStackDiffOptions): ComputeStackDiffOptions {
  const {
    earlier: _earlier,
    untrimmed: _untrimmed,
    previewOrphanAdoption: _adopted,
    ...asLoaded
  } = options;
  return asLoaded;
}

/** What the untrimmed binding takes from today's, reading no Parameter Store again. */
export const reuseOf = (
  merged: Record<string, unknown> | undefined,
  template: CloudFormationTemplate,
  padding: ReadonlyMap<string, Padding>,
  untrimmed: { parameters: Record<string, unknown> } | undefined,
  given: Readonly<Record<string, unknown>> | undefined,
  unbound: ReadonlySet<string>
) => {
  const values = templateBound(merged, template);
  for (const name of unbound) delete values[name];
  return { values, padding, except: passedOtherwise(untrimmed?.parameters, given), unbound };
};
/** Today's comparison, around the padding where an untrimmed binding gives another. */
export function comparedAroundPadding(
  untrimmed: (() => Promise<ReadonlyMap<string, ResourceChange>>) | undefined,
  now: () => Promise<Map<string, ResourceChange>>,
  padding?: string
): Promise<Map<string, ResourceChange>> {
  if (untrimmed === undefined) return now();
  return changesAroundPadding({
    now,
    ...(padding !== undefined && { padding }),
    untrimmed: () => untrimmed().catch(() => undefined),
    unavailable: () => logger.warn(UNTRIMMED_COMPARISON_FAILED),
  });
}

/** What `Fn::Join` / `Fn::Sub` write for a Number parameter; none as an earlier cdkd bound it. */
export const givenTextsOf = (
  template: CloudFormationTemplate,
  merged: Record<string, unknown> | undefined,
  values: Record<string, unknown> | undefined,
  asEarlier: true | undefined,
  held?: Parameters<typeof givenNumberTexts>[3]
): { givenTexts?: ReadonlyMap<string, string | readonly string[]> } =>
  asEarlier === true
    ? {}
    : {
        givenTexts: givenNumberTexts(
          template,
          merged,
          values as Readonly<Record<string, string>> | undefined,
          held
        ),
      };
