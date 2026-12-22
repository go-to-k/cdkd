export function classifyInternalHost(host: string): string | undefined {
  const h = host.replace(/^\[|\]$/g, '');
  if (h === '169.254.169.254' || h === '[fd00:ec2::254]' || h === 'fd00:ec2::254') {
    return 'AWS IMDS (169.254.169.254) — credentials exfiltration risk';
  }
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return 'IPv4 loopback (127.0.0.0/8)';
  if (h === '::1') return 'IPv6 loopback (::1)';
  if (/^169\.254\.\d+\.\d+$/.test(h)) return 'IPv4 link-local (169.254.0.0/16)';
  if (/^fe[89ab][0-9a-f]?:/i.test(h)) return 'IPv6 link-local (fe80::/10)';
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return 'RFC1918 private (10.0.0.0/8)';
  if (/^192\.168\.\d+\.\d+$/.test(h)) return 'RFC1918 private (192.168.0.0/16)';
  const m = /^172\.(\d+)\.\d+\.\d+$/.exec(h);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) {
    return 'RFC1918 private (172.16.0.0/12)';
  }
  return undefined;
}

/** Warn only, never block: this is a developer-loop tool, not a security boundary. */
export function warnSsrfRiskyUri(
  uri: string,
  routeLabel: string,
  warn: (msg: string) => void
): void {
  let host: string;
  try {
    const sanitized = uri.replace(/\{[^/{}]+\}/g, 'x');
    host = new URL(sanitized).hostname;
  } catch {
    return;
  }
  const classification = classifyInternalHost(host);
  if (classification !== undefined) {
    warn(
      `Integration URI for ${routeLabel} points at ${host} — ${classification}. ` +
        `cdkd does NOT block this; ensure the upstream is intentional.`
    );
  }
}
