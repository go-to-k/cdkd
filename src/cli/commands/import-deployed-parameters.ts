/**
 * Deployed parameter values are comparison-only: never bind, log or persist them. Anything not
 * provably equal is divergent.
 */

import { DescribeStacksCommand, type CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { coerceParameterTypedValue } from '../../deployment/intrinsic-function-resolver.js';
import { ssmResolvedValueType } from '../../utils/parameter-types.js';
import { rawParameterValues } from '../../deployment/parameter-constraints.js';
import type { CloudFormationTemplate } from '../../types/resource.js';

interface WarnLogger {
  warn(message: string): void;
}

interface DeployedParameterEntry {
  readonly value: string | undefined;
  readonly resolvedValue: string | undefined;
}

export class DeployedParameters {
  readonly #entries: ReadonlyMap<string, DeployedParameterEntry> | undefined;

  private constructor(entries: ReadonlyMap<string, DeployedParameterEntry> | undefined) {
    this.#entries = entries;
  }

  static fromDescribeStacks(
    parameters: readonly {
      ParameterKey?: string | undefined;
      ParameterValue?: string | undefined;
      ResolvedValue?: string | undefined;
    }[]
  ): DeployedParameters {
    const entries = new Map<string, DeployedParameterEntry>();
    for (const parameter of parameters) {
      if (typeof parameter.ParameterKey !== 'string') continue;
      entries.set(parameter.ParameterKey, {
        value: parameter.ParameterValue,
        resolvedValue: parameter.ResolvedValue,
      });
    }
    return new DeployedParameters(entries);
  }

  static unavailable(): DeployedParameters {
    return new DeployedParameters(undefined);
  }

  /** For an SSM-typed parameter compare the resolved value: `ParameterValue` is only the SSM key. */
  /** `boundText` is the text `bound` came from: Conditions compare a Number by its text. */
  provablyEquals(name: string, type: unknown, bound: unknown, boundText?: string): boolean {
    const entry = this.#entries?.get(name);
    if (entry === undefined || typeof type !== 'string') return false;
    if ((type === 'Number' || type === 'List<Number>') && boundText !== undefined) {
      const members = (text: string): string[] => text.split(',').map((item) => item.trim());
      if (typeof entry.value !== 'string') return false;
      const sameText =
        type === 'Number'
          ? entry.value === boundText
          : members(entry.value).join(',') === members(boundText).join(',');
      if (!sameText) return false;
    }
    const ssmType = type.startsWith('AWS::SSM::Parameter::Value');
    const deployed = ssmType ? entry.resolvedValue : entry.value;
    if (typeof deployed !== 'string') return false;
    const comparedType = ssmType ? ssmResolvedValueType(type) : type;
    const coerced =
      comparedType === undefined ? deployed : coerceParameterTypedValue(deployed, comparedType);
    return stableEquals(coerced, bound);
  }
}

function stableEquals(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((element, index) => stableEquals(element, b[index]));
  }
  if (typeof a === 'string' && typeof b === 'number') {
    return Number.isFinite(b) && a === String(b);
  }
  if (typeof a === 'number' || typeof b === 'number') {
    return typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && a === b;
  }
  if (typeof a === 'string' && typeof b === 'boolean') return a === String(b);
  return typeof a === 'string' && typeof b === 'string' && a === b;
}

export async function readDeployedParameters(
  cfnStackName: string,
  cfnClient: CloudFormationClient,
  logger: WarnLogger,
  displayName: string
): Promise<DeployedParameters>;
export async function readDeployedParameters(
  cfnStackName: string,
  cfnClient: CloudFormationClient,
  logger: WarnLogger,
  displayName: string,
  options: { absentStackIsNoSource: true }
): Promise<DeployedParameters | undefined>;
export async function readDeployedParameters(
  cfnStackName: string,
  cfnClient: CloudFormationClient,
  logger: WarnLogger,
  displayName: string,
  options?: { absentStackIsNoSource: true }
): Promise<DeployedParameters | undefined> {
  try {
    const response = await cfnClient.send(new DescribeStacksCommand({ StackName: cfnStackName }));
    const stack = response.Stacks?.[0];
    if (!stack) {
      logger.warn(unavailableWarning(displayName, 'the stack was not returned'));
      return DeployedParameters.unavailable();
    }
    return DeployedParameters.fromDescribeStacks(stack.Parameters ?? []);
  } catch (err) {
    if (
      options?.absentStackIsNoSource === true &&
      err instanceof Error &&
      err.name === 'ValidationError' &&
      /does not exist/i.test(err.message)
    ) {
      return undefined;
    }
    // Log the error NAME only: an SDK message can echo request input.
    const name =
      err instanceof Error && /^[A-Za-z0-9_.]{1,80}$/.test(err.name) ? err.name : 'error';
    logger.warn(unavailableWarning(displayName, name));
    return DeployedParameters.unavailable();
  }
}

function unavailableWarning(displayName: string, reason: string): string {
  return (
    `Could not read the deployed parameter values of CloudFormation stack '${displayName}' ` +
    `(${reason}). 'cdkd import' needs the cloudformation:DescribeStacks permission to prove that ` +
    `a template parameter was deployed with its 'Default'; without it every resource that ` +
    `depends on a template parameter is imported WITHOUT an observed drift baseline. Review ` +
    `'cdkd diff' before the next 'cdkd deploy'.`
  );
}

export function divergentParameterNames(
  template: CloudFormationTemplate,
  bound: Record<string, unknown>,
  deployed: DeployedParameters,
  inheritedSecretParameters: ReadonlySet<string> = new Set()
): Set<string> {
  const divergent = new Set<string>();
  // The import binds each parameter's Default.
  const boundTexts = rawParameterValues(template, undefined);
  const declared = template.Parameters;
  if (declared === undefined || declared === null || typeof declared !== 'object') {
    return divergent;
  }
  for (const [name, definition] of Object.entries(declared as Record<string, unknown>)) {
    const record =
      definition !== null && typeof definition === 'object'
        ? (definition as Record<string, unknown>)
        : undefined;
    const type = record?.['Type'];
    // `DescribeStacks` masks NoEcho as `****`, which can equal a literal `Default`, so NoEcho is
    // never provable.
    const noEcho = record?.['NoEcho'];
    // Case-folded on purpose, wider than `isNoEchoDeclared`: this only withholds a proof.
    if (
      noEcho === true ||
      (typeof noEcho === 'string' && noEcho.toLowerCase() === 'true') ||
      inheritedSecretParameters.has(name)
    ) {
      divergent.add(name);
      continue;
    }
    if (
      !Object.hasOwn(bound, name) ||
      !deployed.provablyEquals(name, type, bound[name], boundTexts.get(name))
    ) {
      divergent.add(name);
    }
  }
  return divergent;
}
