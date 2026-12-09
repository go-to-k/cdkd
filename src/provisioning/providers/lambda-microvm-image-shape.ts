/**
 * go-to-k/cdkd#7946: the `AWS::Lambda::MicrovmImage` values the provider's
 * mappers cannot read. `mapLogging` / `mapHooks` / `mapCpuConfigurations` /
 * `mapResources` used to drop them, so the image was built without the declared block (or
 * element) and the deploy reported success. CloudFormation refuses each one
 * at template validation (us-west-2, 2026-12-10: `Logging: 'x'` -> "expected
 * type: JSONObject, found: String"; `CpuConfigurations: ['ARM_64']` -> the
 * same at `CpuConfigurations/0`; `MinimumMemoryInMiB: 'abc'` -> "expected
 * type: Integer, found: String").
 *
 * Not here, because CloudFormation accepts them (same measurement): a
 * `Logging` object that is neither `Disabled: true` nor a `CloudWatch` block
 * (`{}`, `{Disabled: false}`) builds the image with the default CloudWatch log
 * group, on create and on an update from `Disabled: true`, and the request
 * that omits `logging` gets the same from Lambda. A missing required member
 * (`Architecture`, `MinimumMemoryInMiB`) is refused by the nested-required
 * pre-flight.
 */

import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { markRefusedBeforeApplying } from '../../deployment/prior-attempt-scope.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A number, or a numeric string (a resolved `Ref` to a Number parameter). */
function isNumeric(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
}

/** The first unreadable value, phrased for an error, or `undefined`. */
export function microvmImageShapeRefusal(properties: Record<string, unknown>): string | undefined {
  const logging = properties['Logging'];
  if (logging != null) {
    if (!isPlainRecord(logging)) return 'Logging must be an object';
    const cloudWatch = logging['CloudWatch'];
    if (cloudWatch != null && !isPlainRecord(cloudWatch)) {
      return 'Logging.CloudWatch must be an object';
    }
  }
  const hooks = properties['Hooks'];
  if (hooks != null) {
    if (!isPlainRecord(hooks)) return 'Hooks must be an object';
    for (const key of ['MicrovmHooks', 'MicrovmImageHooks']) {
      if (hooks[key] != null && !isPlainRecord(hooks[key])) return `Hooks.${key} must be an object`;
    }
  }
  const cpu = properties['CpuConfigurations'];
  if (cpu != null) {
    if (!Array.isArray(cpu)) return 'CpuConfigurations must be a list';
    const bad = cpu.findIndex((c) => !isPlainRecord(c) || typeof c['Architecture'] !== 'string');
    if (bad !== -1) {
      return `CpuConfigurations[${bad}] must be an object with a string Architecture`;
    }
  }
  const resources = properties['Resources'];
  if (resources != null) {
    if (!Array.isArray(resources)) return 'Resources must be a list';
    const bad = resources.findIndex(
      (r) => !isPlainRecord(r) || !isNumeric(r['MinimumMemoryInMiB'])
    );
    if (bad !== -1) {
      return `Resources[${bad}] must be an object with a numeric MinimumMemoryInMiB`;
    }
  }
  return undefined;
}

/**
 * Refuse an unreadable value before any AWS call: non-retryable, and on an
 * update refused-before-applying. A state replay cannot edit its record, so
 * it warns and the mappers leave the value out, as before.
 */
export function refuseUnreadableMicrovmImageShape(
  properties: Record<string, unknown>,
  site: {
    logicalId: string;
    resourceType: string;
    physicalId?: string | undefined;
    replayingState?: boolean | undefined;
    warn: (message: string) => void;
  }
): void {
  const problem = microvmImageShapeRefusal(properties);
  if (problem === undefined) return;
  const verb = site.physicalId === undefined ? 'create' : 'update';
  if (site.replayingState === true) {
    site.warn(
      `MicroVM image ${site.logicalId}: ${problem}; CloudFormation refuses it too. ` +
        `The replayed ${verb} leaves it out.`
    );
    return;
  }
  const error = markNonRetryable(
    new ProvisioningError(
      `Cannot ${verb} MicroVM image ${site.logicalId}: ${problem}; CloudFormation refuses it too. Nothing was changed.`,
      site.resourceType,
      site.logicalId,
      site.physicalId
    )
  );
  throw site.physicalId === undefined ? error : markRefusedBeforeApplying(error);
}
