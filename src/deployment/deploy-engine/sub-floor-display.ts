import {
  attributionRefusedParameters,
  cutSecretParameters,
} from '../secret-redaction/nested-stack/parameter-tables.js';
import { literalTextHoldsSubFloorSecret } from '../secret-redaction/positions.js';
import { cutParametersInScope } from '../secret-redaction/cut-parameter-scope.js';
import {
  calculatorMaskingPassedSecretLines,
  taintedNamesOf,
} from '../../cli/commands/diff-recursive/passed-secret-display.js';
import type { DiffCalculator } from '../../analyzer/diff-calculator.js';
import type { RecordedSecretValues } from '../secret-redaction.js';
import type { CloudFormationTemplate } from '../../types/resource.js';

function holdsSubFloorText(value: unknown, secrets: RecordedSecretValues): boolean {
  if (typeof value === 'string') return literalTextHoldsSubFloorSecret(value, secrets);
  if (Array.isArray(value)) return value.some((item) => holdsSubFloorText(item, secrets));
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some((item) => holdsSubFloorText(item, secrets));
  }
  return false;
}

export function subFloorDisplayTainted(
  template: CloudFormationTemplate,
  diffParameters: Record<string, unknown>,
  inheritedSecrets: RecordedSecretValues | undefined
): Set<string> {
  const inScope = cutParametersInScope();
  const marks =
    inheritedSecrets === undefined ? undefined : attributionRefusedParameters.get(inheritedSecrets);
  const cut =
    inheritedSecrets === undefined ? undefined : cutSecretParameters.get(inheritedSecrets);
  if (marks === undefined && cut === undefined && inScope.size === 0) return new Set();
  const passed = new Set<string>();
  for (const [name, value] of Object.entries(diffParameters)) {
    if (cut?.has(name) === true || inScope.has(name)) passed.add(name);
    else if (
      inheritedSecrets !== undefined &&
      marks?.get(name) === 'sub-floor' &&
      holdsSubFloorText(value, inheritedSecrets)
    )
      passed.add(name);
  }
  return passed.size === 0 ? passed : taintedNamesOf(template, passed);
}

export function deployCalculatorMaskingSubFloorLines(
  calculator: DiffCalculator,
  template: CloudFormationTemplate,
  tainted: ReadonlySet<string>
): DiffCalculator {
  const masked = calculatorMaskingPassedSecretLines(calculator, template, tainted);
  if (masked === calculator) return calculator;
  return new Proxy(calculator, {
    get: (target, property, receiver) =>
      property === 'logger' ? masked.logger : Reflect.get(target, property, receiver),
    set: (target, property, value) => Reflect.set(target, property, value),
  });
}
