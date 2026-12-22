/**
 * XML turns CR in keys into LF, so list with EncodingType=url. Decode keys, prefixes,
 * NextKeyMarker; never continuation tokens or version-id markers.
 */

export function decodeListingKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    // S3 url encoding is form-style: replace `+` BEFORE percent-decoding, so a real `%2B` stays a
    // `+`.
    return decodeURIComponent(value.replace(/\+/g, '%20'));
  } catch (error) {
    throw new Error(
      `S3 returned a listing key that is not valid URL encoding: ${JSON.stringify(value)}. ` +
        `cdkd takes every listing with EncodingType='url' so a key containing a carriage ` +
        `return survives the XML round-trip; a value that will not decode cannot be addressed ` +
        `safely, so this listing is refused rather than acted on.`,
      { cause: error }
    );
  }
}

export const LISTING_ENCODING_TYPE = 'url' as const;
