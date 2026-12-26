import {
  GetBucketTaggingCommand,
  PutBucketTaggingCommand,
  type S3Client,
  type Tag,
} from '@aws-sdk/client-s3';
import { describeAwsFailure } from './aws-failure-text.js';

/** S3's per-bucket tag cap. */
export const S3_MAX_BUCKET_TAGS = 50;

/**
 * The bucket's tag set (empty when it has none), or `absent` when the bucket does not exist. Any
 * other error is thrown: the caller decides whether a denied read fails closed.
 */
export async function readBucketTags(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  expectedBucketOwner: string
): Promise<Tag[] | 'absent'> {
  try {
    const out = await s3.send(
      new GetBucketTaggingCommand({ Bucket: bucket, ExpectedBucketOwner: expectedBucketOwner })
    );
    return out.TagSet ?? [];
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'NoSuchTagSet') return [];
    if (name === 'NoSuchBucket' || name === 'NotFound') return 'absent';
    throw error;
  }
}

export type TagWrite = { ok: true } | { ok: false; reason: string };

/** PutBucketTagging replaces the whole set, so read and merge; never throws. */
export async function mergeBucketTag(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  expectedBucketOwner: string,
  tag: { Key: string; Value: string }
): Promise<TagWrite> {
  try {
    const tags = await readBucketTags(s3, bucket, expectedBucketOwner);
    if (tags === 'absent') return { ok: false, reason: 'the bucket does not exist' };
    if (tags.some((t) => t.Key === tag.Key && t.Value === tag.Value)) return { ok: true };
    const kept = tags.filter((t) => t.Key !== tag.Key);
    if (kept.length >= S3_MAX_BUCKET_TAGS) {
      return { ok: false, reason: `the bucket already has ${S3_MAX_BUCKET_TAGS} tags` };
    }
    await s3.send(
      new PutBucketTaggingCommand({
        Bucket: bucket,
        ExpectedBucketOwner: expectedBucketOwner,
        Tagging: { TagSet: [...kept, tag] },
      })
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: describeAwsFailure(error).detail };
  }
}
