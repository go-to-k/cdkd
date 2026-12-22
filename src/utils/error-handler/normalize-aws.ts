import { isPasteableIdent } from '../display-safe.js';
import { safeStringify } from '../aws-failure-text.js';

export interface NormalizeAwsErrorContext {
  bucket?: string;
  operation?: string;
}

function bucketNames(bucket: string | undefined): {
  subject: string;
  object: string;
  quoted: string;
} {
  if (bucket === undefined) {
    return {
      subject: "Bucket '<unknown bucket>'",
      object: "bucket '<unknown bucket>'",
      quoted: "'<unknown bucket>'",
    };
  }
  if (isPasteableIdent(bucket)) {
    return { subject: `Bucket '${bucket}'`, object: `bucket '${bucket}'`, quoted: `'${bucket}'` };
  }
  const described = 'a bucket whose name is not a plain identifier';
  return {
    subject: 'A bucket whose name is not a plain identifier',
    object: described,
    quoted: described,
  };
}

/**
 * Bucket name is untrusted: quote it only if a plain identifier. Rewrites keep the SDK error as
 * `cause` for retry classifiers.
 */
export function normalizeAwsError(err: unknown, context: NormalizeAwsErrorContext = {}): Error {
  if (!(err instanceof Error)) {
    return new Error(safeStringify(err), { cause: err });
  }

  const isUnknown = err.name === 'Unknown' || err.message === 'UnknownError';
  if (!isUnknown) return err;

  const meta = (err as { $metadata?: { httpStatusCode?: number } }).$metadata;
  const status = meta?.httpStatusCode;
  const bucket = bucketNames(context.bucket);
  const operation = context.operation ?? 'operation';

  switch (status) {
    case 301: {
      const responseHeaders = (err as { $response?: { headers?: Record<string, string> } })
        .$response?.headers;
      const region =
        responseHeaders?.['x-amz-bucket-region'] ?? responseHeaders?.['X-Amz-Bucket-Region'];
      const where = region ? ` (in ${region})` : '';
      return new Error(
        `${bucket.subject}${where} is in a different region than the client. ` +
          `cdkd resolves this automatically; if you see this message, please report it.`,
        { cause: err }
      );
    }
    case 403:
      return new Error(`Access denied to ${bucket.object}. Verify credentials and bucket policy.`, {
        cause: err,
      });
    case 404:
      return new Error(`${bucket.subject} does not exist.`, { cause: err });
    default: {
      const statusStr = status !== undefined ? `HTTP ${status}` : 'unknown HTTP status';
      return new Error(
        `S3 error during ${operation} on ${bucket.quoted} (${statusStr}). ` +
          `See CloudTrail for details.`,
        { cause: err }
      );
    }
  }
}
