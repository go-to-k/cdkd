# S3 + CloudFront Example

This example deploys an S3 bucket with a CloudFront distribution using Origin Access Identity (OAI) for secure access.

## Resources

- **S3 Bucket** - Private bucket with all public access blocked
- **CloudFront Origin Access Identity** - OAI for secure S3 access
- **CloudFront Distribution** - CDN with S3 origin, HTTPS redirect
- **S3 Bucket Policy** - Grants OAI read access to bucket objects
- **CloudFront Public Key + Key Group** - A `/private/*` behavior restricted to signed URLs (`trustedKeyGroups`, issue #5393)
- **Log buckets** - Two ACL-enabled buckets: the distribution logs to the first; `verify.sh` switches it to the second out of band and asserts `cdkd drift` reports `Logging.Bucket` (issue #6854)

## What it demonstrates

- Removing the log bucket while keeping the cookie setting, and removing tenant parameters without changing the connection mode (#9912)
- S3 bucket creation with `removalPolicy: DESTROY`
- CloudFront OAI integration with S3
- Bucket policy granting read access to OAI principal
- Resource dependencies (Distribution depends on Bucket and OAI)
- `Fn::GetAtt` for outputs (distribution domain name, bucket ARN)

## Notes

- CloudFront distributions can take 5-15 minutes to create
- CloudFront distributions can also take several minutes to delete
- The bucket is created with `BlockPublicAccess.BLOCK_ALL` for security

## Deploy

```bash
cdkd deploy S3CloudFrontStack
```

## Destroy

```bash
cdkd destroy S3CloudFrontStack
```
