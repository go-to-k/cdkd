import { sameFilledValue } from './drift-filled-value.js';
import { sameLogGroupArn } from './drift-log-group-arns.js';
import { sameScalarText } from './drift-scalar-text.js';

const TUNNELS = 'VpnTunnelOptionsSpecifications';
const CIDR = 'TunnelInsideCidr';

type Tunnel = Readonly<Record<string, unknown>>;

/**
 * EC2 answers with both tunnels of a VPN connection in its own order, with an empty list for each
 * algorithm left to its default, the logs that are off, and an inside CIDR it picked. Where the
 * declared options are all there and nothing else is set, the read is the baseline's own list; any
 * other read is returned as it is, so `drift` shows it whole.
 */
export function withoutVpnTunnelDefaults(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::EC2::VPNConnection') return aws;
  const declared = tunnelsOf(baseline);
  const read = tunnelsOf(aws);
  if (declared === undefined || read === undefined || declared.length > read.length) return aws;
  const left = [...read];
  // A declared CIDR names its tunnel, so those pick first.
  for (const own of [...declared].sort((a, b) => Number(CIDR in b) - Number(CIDR in a))) {
    const at = left.findIndex((live) =>
      sameOptions(own, CIDR in own ? live : { ...live, [CIDR]: undefined })
    );
    if (at < 0) return aws;
    left.splice(at, 1);
  }
  const othersUnset = left.every((live) => sameOptions({}, { ...live, [CIDR]: undefined }));
  return othersUnset ? { ...aws, [TUNNELS]: baseline[TUNNELS] } : aws;
}

function tunnelsOf(properties: Record<string, unknown>): Tunnel[] | undefined {
  const tunnels = properties[TUNNELS];
  if (!Array.isArray(tunnels)) return undefined;
  const isTunnel = (item: unknown): item is Tunnel =>
    typeof item === 'object' && item !== null && !Array.isArray(item);
  return tunnels.every(isTunnel) ? tunnels : undefined;
}

function sameOptions(own: Tunnel, live: Tunnel): boolean {
  const [a, b] = [setOptions(own), setOptions(live)];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => {
    const [sent, read] = [a[key], b[key]];
    return (
      sameFilledValue(sent, read) ||
      sameScalarText(sent, read) ||
      (typeof sent === 'string' && typeof read === 'string' && sameLogGroupArn(sent, read))
    );
  });
}

function setOptions(tunnel: Tunnel): Tunnel {
  const isSet = (value: unknown): boolean =>
    value !== undefined && !(Array.isArray(value) && value.length === 0);
  const { LogOptions: logs, ...rest } = tunnel;
  const options = Object.fromEntries(Object.entries(rest).filter(([, value]) => isSet(value)));
  const cloudWatch = (logs as { CloudwatchLogOptions?: object } | undefined)?.CloudwatchLogOptions;
  const on = Object.entries(cloudWatch ?? {}).filter(
    ([, value]) => isSet(value) && value !== false && !sameScalarText(value, false)
  );
  return { ...options, ...Object.fromEntries(on) };
}
