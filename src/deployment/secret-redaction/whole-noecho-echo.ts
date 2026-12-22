import { SECRET_MASK } from './pairs.js';
import { isPlainObject } from './rules.js';
import { noEchoLeavesOf, valueAtCoordinate } from './noecho-leaves.js';
import { isCustomResourceType, templateGetAttNamesOf } from './secret-attribute-keys.js';
import { echoesPublicProperty } from './public-provenance.js';

export function wholeNoEchoEchoTest(
  resourceType: unknown,
  template: object | undefined,
  logicalId: string,
  inputs: Iterable<unknown>,
  stackName: string | undefined,
  physicalId: unknown
): ((name: string, value: unknown) => boolean) | undefined {
  const whole = new Set<string>();
  for (const value of inputs) {
    if (typeof value !== 'string' || value === '' || value.includes(SECRET_MASK)) continue;
    // No length floor here: values of needle length are matched whole too.
    if (value !== stackName) whole.add(value);
  }
  if (whole.size === 0 || template === undefined || !isCustomResourceType(resourceType)) {
    return undefined;
  }
  const reads = templateGetAttNamesOf(template, logicalId);
  if (reads === 'any') return undefined;
  return (name, value) =>
    typeof value === 'string' && value !== physicalId && whole.has(value) && !reads.has(name);
}

export function withWholeNoEchoEchoesDeclared<
  R extends {
    resourceType?: unknown;
    physicalId?: unknown;
    attributes?: Record<string, unknown>;
    noEchoAttributeNames?: unknown;
    noEchoLeaves?: unknown;
    properties?: unknown;
    maskedPropertyFingerprints?: unknown;
  },
>(
  record: R,
  bags: readonly unknown[],
  template: object | undefined,
  logicalId: string,
  stackName: string,
  stored?: Record<string, unknown>
): R {
  const attributes = record.attributes;
  if (!isPlainObject(attributes)) return record;
  const coordinates = noEchoLeavesOf(record);
  if (coordinates === undefined || coordinates.length === 0) return record;
  const inputs = bags.flatMap((bag) =>
    coordinates.map((coordinate) => valueAtCoordinate(bag, coordinate))
  );
  const test = wholeNoEchoEchoTest(
    record.resourceType,
    template,
    logicalId,
    inputs,
    stackName,
    record.physicalId
  );
  if (test === undefined) return record;
  const echoed = Object.entries(attributes)
    .filter(([name, value]) => {
      const held = stored !== undefined && Object.hasOwn(stored, name) ? stored[name] : value;
      return test(name, held) && !echoesPublicProperty(name, held, record);
    })
    .map(([name]) => name);
  if (echoed.length === 0) return record;
  const masked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(attributes)) {
    Object.defineProperty(masked, name, {
      value: echoed.includes(name) ? SECRET_MASK : value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const declared = Array.isArray(record.noEchoAttributeNames)
    ? record.noEchoAttributeNames.filter((name): name is string => typeof name === 'string')
    : [];
  return {
    ...record,
    attributes: masked,
    noEchoAttributeNames: [...new Set([...declared, ...echoed])].sort(),
  };
}
