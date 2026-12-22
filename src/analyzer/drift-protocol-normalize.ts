import { canonicalizeIpProtocolValue } from '../utils/ip-protocol.js';

const IP_PROTOCOL_PATHS: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::EC2::SecurityGroupIngress', ['IpProtocol']],
  ['AWS::EC2::SecurityGroupEgress', ['IpProtocol']],
  [
    'AWS::EC2::SecurityGroup',
    ['SecurityGroupIngress[].IpProtocol', 'SecurityGroupEgress[].IpProtocol'],
  ],
]);

function rewriteAtPath(properties: unknown, path: string): unknown {
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    return properties;
  }
  const bag = properties as Record<string, unknown>;

  const arrayMarker = path.indexOf('[].');
  if (arrayMarker === -1) {
    if (!(path in bag)) return properties;
    const next = canonicalizeIpProtocolValue(bag[path]);
    if (next === bag[path]) return properties;
    return { ...bag, [path]: next };
  }

  const arrayKey = path.slice(0, arrayMarker);
  const elementKey = path.slice(arrayMarker + '[].'.length);
  const list = bag[arrayKey];
  if (!Array.isArray(list)) return properties;

  let changed = false;
  const mapped = list.map((element) => {
    if (element === null || typeof element !== 'object' || Array.isArray(element)) return element;
    const rule = element as Record<string, unknown>;
    if (!(elementKey in rule)) return element;
    const next = canonicalizeIpProtocolValue(rule[elementKey]);
    if (next === rule[elementKey]) return element;
    changed = true;
    return { ...rule, [elementKey]: next };
  });
  if (!changed) return properties;
  return { ...bag, [arrayKey]: mapped };
}

export function canonicalizeIpProtocols(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  resourceType: string
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  const paths = IP_PROTOCOL_PATHS.get(resourceType);
  if (paths === undefined) return { baseline, aws };

  let nextBaseline: unknown = baseline;
  let nextAws: unknown = aws;
  for (const path of paths) {
    nextBaseline = rewriteAtPath(nextBaseline, path);
    nextAws = rewriteAtPath(nextAws, path);
  }
  return {
    baseline: nextBaseline as Record<string, unknown>,
    aws: nextAws as Record<string, unknown>,
  };
}
