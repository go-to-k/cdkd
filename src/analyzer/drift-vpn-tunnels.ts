import { sameFilledValue } from './drift-filled-value.js';
import { sameLogGroupArn } from './drift-log-group-arns.js';
import { sameScalarText } from './drift-scalar-text.js';

const TUNNELS = 'VpnTunnelOptionsSpecifications';
const CIDR = 'TunnelInsideCidr';

type Tunnel = Readonly<Record<string, unknown>>;

const values = (...items: readonly (string | number)[]): unknown =>
  items.map((Value) => ({ Value }));

const ENCRYPTION = values('AES128', 'AES256', 'AES128-GCM-16', 'AES256-GCM-16');
const INTEGRITY = values('SHA1', 'SHA2-256', 'SHA2-384', 'SHA2-512');

/**
 * What an option left out of a template means: the default of the CloudFormation property page, or
 * of the Site-to-Site VPN user guide where that page names none.
 */
export const VPN_TUNNEL_DEFAULTS: Readonly<Record<string, unknown>> = {
  DPDTimeoutAction: 'clear',
  // The EC2 modify API and the user guide say 40, which EC2 does not apply to an omitted option.
  DPDTimeoutSeconds: 30,
  EnableTunnelLifecycleControl: false,
  IKEVersions: values('ikev1', 'ikev2'),
  Phase1DHGroupNumbers: values(2, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24),
  Phase1EncryptionAlgorithms: ENCRYPTION,
  Phase1IntegrityAlgorithms: INTEGRITY,
  Phase1LifetimeSeconds: 28800,
  Phase2DHGroupNumbers: values(2, 5, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24),
  Phase2EncryptionAlgorithms: ENCRYPTION,
  Phase2IntegrityAlgorithms: INTEGRITY,
  Phase2LifetimeSeconds: 3600,
  RekeyFuzzPercentage: 100,
  RekeyMarginTimeSeconds: 270,
  ReplayWindowSize: 1024,
  StartupAction: 'add',
};

/** EC2 reads a list left to its default back empty. */
export function isVpnTunnelDefault(option: string, value: unknown): boolean {
  if (!Object.hasOwn(VPN_TUNNEL_DEFAULTS, option)) return false;
  if (Array.isArray(value) && value.length === 0) return true;
  const byDefault = VPN_TUNNEL_DEFAULTS[option];
  return sameFilledValue(byDefault, value) || sameScalarText(byDefault, value);
}

/**
 * EC2 answers with both tunnels of a VPN connection in its own order, with an empty list for each
 * algorithm left to its default, the logs that are off, and an inside CIDR it picked. An option at
 * its default is the same as one left out, on either side. Where the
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
  const options = Object.fromEntries(
    Object.entries(rest).filter(([key, value]) => isSet(value) && !isVpnTunnelDefault(key, value))
  );
  const cloudWatch = (logs as { CloudwatchLogOptions?: object } | undefined)?.CloudwatchLogOptions;
  const on = Object.entries(cloudWatch ?? {}).filter(
    ([, value]) => isSet(value) && value !== false && !sameScalarText(value, false)
  );
  return { ...options, ...Object.fromEntries(on) };
}
