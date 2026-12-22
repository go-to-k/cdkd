const IPV6_LITERAL_CHARS = /^[0-9A-Fa-f:.]+$/;

/** A zone id is dropped: no URL parser accepts one, raw or percent-encoded. */
export function formatHostForAuthority(host: string): string {
  const wrapped = host.length > 1 && host.startsWith('[') && host.endsWith(']');
  const inner = wrapped ? host.slice(1, -1) : host;
  if (!inner.includes(':')) return host;
  const zoneAt = inner.indexOf('%');
  const literal = zoneAt === -1 ? inner : inner.slice(0, zoneAt);
  if (!IPV6_LITERAL_CHARS.test(literal)) return host;
  return `[${literal}]`;
}

export function formatAuthority(host: string, port: number | string): string {
  return `${formatHostForAuthority(host)}:${port}`;
}
