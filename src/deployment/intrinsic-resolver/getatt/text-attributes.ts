import { isPlainObject } from '../../../provisioning/cc-patch-model.js';

/** `scalar`: the held number or boolean is already the attribute's text. */
type TextShape = 'url-list' | 'json' | 'scalar';

/**
 * Attributes CloudFormation answers as text while the property of the same name holds something
 * else. Every SHAPE_MISMATCHED_GETATT_ATTRIBUTES entry needs a row.
 */
export const TEXT_ATTRIBUTE_SHAPES: Readonly<Record<string, Readonly<Record<string, TextShape>>>> =
  {
    'AWS::DocDB::DBCluster': { Port: 'scalar' },
    'AWS::Events::EventBus': { Policy: 'json' },
    'AWS::MediaLive::Input': { Destinations: 'url-list', Sources: 'url-list' },
  };

/** `value` as CloudFormation answers the attribute. */
export function asAttributeText(
  resourceType: string,
  attributeName: string,
  value: unknown
): unknown {
  const row = Object.hasOwn(TEXT_ATTRIBUTE_SHAPES, resourceType)
    ? TEXT_ATTRIBUTE_SHAPES[resourceType]!
    : {};
  const shape = Object.hasOwn(row, attributeName) ? row[attributeName] : undefined;
  if (shape === 'json') return isPlainObject(value) ? JSON.stringify(value) : value;
  if (shape !== 'url-list' || !Array.isArray(value)) return value;
  return (value as unknown[]).map((entry) =>
    isPlainObject(entry) && typeof entry['Url'] === 'string' ? entry['Url'] : entry
  );
}
