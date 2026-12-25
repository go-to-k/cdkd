/**
 * SigV4 signs the host, so sign for this endpoint, never rewrite after. The presigned URL is a
 * bearer credential: log at most the origin.
 */

import { S3Client } from '@aws-sdk/client-s3';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';

export const CR_S3_ENDPOINT_ENV = 'CDKD_CR_S3_ENDPOINT_URL';

export interface CustomResourceS3Endpoint {
  readonly url: string;
  readonly origin: string;
  readonly httpsOnDefaultPort: boolean;
}

function refuse(reason: string): never {
  throw new CdkdError(
    `${CR_S3_ENDPOINT_ENV} ${reason}. Set it to an http:// or https:// endpoint ` +
      `(e.g. http://s3:4566) that the custom resource's Lambda can reach, or unset it.`,
    'INVALID_CR_S3_ENDPOINT_URL'
  );
}

export function customResourceS3Endpoint(
  env: NodeJS.ProcessEnv = process.env
): CustomResourceS3Endpoint | undefined {
  const raw = env[CR_S3_ENDPOINT_ENV];
  if (raw === undefined || raw === '') return undefined;
  const value = raw.trim();
  if (value === '') refuse('is set to whitespace only');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    refuse('is not a URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    refuse('must use http:// or https://');
  }
  if (parsed.username !== '' || parsed.password !== '') refuse('must not carry user info');
  if (parsed.search !== '' || parsed.hash !== '') refuse('must not carry a query or fragment');
  // WHATWG URL empties `port` for the scheme's default, so `https://h:443` reads as ''.
  return {
    url: value,
    origin: parsed.origin,
    httpsOnDefaultPort: parsed.protocol === 'https:' && parsed.port === '',
  };
}

let warnedNodeHandlersCannotRespond = false;

/**
 * CDK's Node.js handlers drop the URL's scheme and port and PUT to https port 443; the inline
 * cfn-response / cfnresponse modules cdkd adds do not, so only warn.
 */
export function warnIfNodeHandlersCannotRespond(
  endpoint: CustomResourceS3Endpoint,
  logger: { warn(message: string): void }
): void {
  if (endpoint.httpsOnDefaultPort || warnedNodeHandlersCannotRespond) return;
  warnedNodeHandlersCannotRespond = true;
  logger.warn(
    safeMsg`${CR_S3_ENDPOINT_ENV} (${endpoint.origin}) is not https on port 443. ` +
      `CDK's Node.js custom-resource handlers (e.g. S3 autoDeleteObjects, AwsCustomResource, ` +
      `the Provider framework) send their response to https on port 443 whatever the ` +
      `ResponseURL's scheme and port, so they cannot respond to this endpoint and the custom ` +
      `resource waits until it times out. Serve the emulator's S3 over TLS on port 443 ` +
      `(e.g. behind a TLS-terminating proxy), with a certificate the Lambda runtime trusts, ` +
      safeMsg`and set ${CR_S3_ENDPOINT_ENV}=https://<host>. ` +
      `Python cfnresponse handlers are unaffected, and so are inline Node.js handlers that ` +
      `require the cfn-response module, unless Cloud Control API created the function.`
  );
}

export function resetNodeHandlerResponseWarning(): void {
  warnedNodeHandlersCannotRespond = false;
}

const presignClients = new WeakMap<S3Client, { url: string; client: Promise<S3Client> }>();

export function responsePresignClient(
  base: S3Client,
  endpoint: CustomResourceS3Endpoint
): Promise<S3Client> {
  const cached = presignClients.get(base);
  if (cached !== undefined && cached.url === endpoint.url) return cached.client;
  const client = buildPresignClient(base, endpoint);
  presignClients.set(base, { url: endpoint.url, client });
  client.catch(() => {
    if (presignClients.get(base)?.client === client) presignClients.delete(base);
  });
  return client;
}

async function buildPresignClient(
  base: S3Client,
  endpoint: CustomResourceS3Endpoint
): Promise<S3Client> {
  const config = (base as { config?: { region?: unknown; credentials?: unknown } }).config;
  const region =
    typeof config?.region === 'function'
      ? await (config.region as () => Promise<unknown>)()
      : undefined;
  const credentials = config?.credentials;

  return new S3Client({
    ...ambientClientDefaults(),
    ...s3ClientDefaults({ explicitEndpoint: true }),
    ...(typeof region === 'string' && region !== '' && { region }),
    ...(credentials !== undefined && { credentials: credentials as never }),
    endpoint: endpoint.url,
  });
}
