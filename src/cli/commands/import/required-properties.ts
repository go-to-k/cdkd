// cfn-verdict: import-required-properties (dated in scripts/cfn-verdicts.ts, #8006)
import type { TemplateResource } from '../../../types/resource.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { logicalIdShown } from '../../../provisioning/composite-id.js';
import { validateTopLevelRequiredProperties } from '../../../provisioning/provider-registry/validate.js';
import { validateUndeclaredProperties } from '../../../provisioning/undeclared-properties.js';

export async function refuseImportPropertyViolations(
  resources: Iterable<{ logicalId: string; resource: TemplateResource }>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  outcome: string,
  stackShown?: string
): Promise<void> {
  const shown = [...resources]
    .filter(
      ({ resource }) =>
        typeof resource.Condition !== 'string' || conditions?.[resource.Condition] === true
    )
    .map(({ logicalId, resource }) => ({
      logicalId:
        stackShown === undefined
          ? logicalIdShown(logicalId)
          : `${stackShown}/${logicalIdShown(logicalId)}`,
      resourceType: resource.Type,
      properties: resource.Properties,
    }));
  validateTopLevelRequiredProperties(shown, conditions, outcome);
  await validateUndeclaredProperties(
    shown.map((r) => ({ ...r, properties: withoutUndecidedKeys(r.properties, conditions) })),
    conditions,
    new Set(),
    undefined,
    outcome
  );
}

function withoutUndecidedKeys(
  properties: Record<string, unknown> | undefined,
  conditions: Readonly<Record<string, boolean>> | undefined
): Record<string, unknown> | undefined {
  if (
    typeof properties !== 'object' ||
    properties === null ||
    Array.isArray(properties) ||
    // Leave intrinsic bags alone: dropping their Fn::If key would expose the sibling keys it
    // discards.
    Object.keys(properties).some((key) => key === 'Ref' || key.startsWith('Fn::'))
  ) {
    return properties;
  }
  return Object.fromEntries(
    Object.entries(properties).filter(([, value]) => !undecidedIf(value, conditions))
  );
}

function undecidedIf(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): boolean {
  if (typeof value !== 'object' || value === null || !hasOwnKey(value, 'Fn::If')) return false;
  const args = (value as Record<string, unknown>)['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return false;
  const verdict =
    conditions !== undefined && hasOwnKey(conditions, args[0]) ? conditions[args[0]] : undefined;
  if (typeof verdict !== 'boolean') return true;
  return undecidedIf(verdict ? args[1] : args[2], conditions);
}
