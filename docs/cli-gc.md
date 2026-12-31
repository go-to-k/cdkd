---
title: cdkd gc
description: "Delete unreferenced assets, abandoned custom-resource response placeholders and orphaned wait condition signal objects from cdkd-owned storage with cdkd gc."
---

# cdkd gc

`cdkd gc` deletes the assets that no stack references any more from one
region's cdkd-owned asset storage. That storage is the asset bucket and ECR
repository that [`cdkd bootstrap`](cli-bootstrap.md) creates. Run `cdkd gc`
when the asset bucket has grown.

> [!IMPORTANT]
> **Experimental.** The AWS CDK CLI still marks `cdk gc`, its command for CDK
> bootstrap storage, unstable. `cdkd gc` may take up its options or design once
> that settles, so the options and what a run collects can change. From v1.0.0,
> an experimental feature is outside the
> [Compatibility Promise](public-contract.md#experimental-features): a minor
> release can change or remove it, and the release notes call that out. The
> mark is about compatibility: the [guards](#guards) on what gc deletes apply
> in full.

```bash
# print what would be deleted
cdkd gc --dry-run

# delete, after a confirmation prompt
cdkd gc

# delete without prompting (CI)
cdkd gc --yes

# collect another region's asset storage
cdkd gc --region us-west-2

# also collect assets between 7 and 30 days old
cdkd gc --older-than 7d
```

Assets pile up because `cdkd destroy` never deletes them. Another stack, or a
later rollback, may reference the same content hash.

`cdkd gc` collects only the storage the region's marker names. It refuses a
marker that names the state bucket, or CDK-shaped storage
(`cdk-<qualifier>-assets-*`, `cdk-<qualifier>-container-assets-*`,
`cdk-hnb659fds-*`, `cdktoolkit-stagingbucket-*`) that a CloudFormation stack
owns, so it does not touch CDK bootstrap storage. That stays the job of `cdk gc`, which in turn cannot reach cdkd-owned
storage. See [Guards](#guards) for the ownership check.

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `--region <region>` | see [Which region is collected](#which-region-is-collected) | Region whose asset storage to collect. |
| `--older-than <duration>` | `30d` | Never delete an object or image newer than this, even when unreferenced. Accepts `<n>d` and `<n>h`. |
| `--dry-run` | `false` | Print the plan and exit, without prompting or deleting. |
| `-y`, `--yes` | `false` | Skip the confirmation prompt. |
| `--state-bucket <bucket>` | `cdkd-state-{accountId}` | The bucket holding cdkd state. |
| `--profile <profile>` | | AWS profile. |
| `--role-arn <arn>` | `CDKD_ROLE_ARN` | IAM role to assume for AWS API calls. |
| `--verbose` | `false` | Debug-level logging. |

## What gc collects

| What | Where | Scope |
| --- | --- | --- |
| Unreferenced file assets | The region's asset bucket | One region per run |
| Unreferenced container images | The region's ECR repository | One region per run |
| [Abandoned custom-resource response placeholders](#custom-resource-response-placeholders) | The state bucket | The whole account |
| [Orphaned wait condition signal objects](#wait-condition-signal-objects) | The state bucket | The whole account |

An asset is unreferenced when no state file and no pending rollback journal
in the state bucket mentions it. gc reads every one, so it sees the stacks
deployed under any `--state-prefix`, and nested stacks as well. The journal
holds what a [`cdkd rollback`](cli-rollback.md) would restore, so an asset a
failed deploy replaced stays protected until the rollback runs.
[What counts as a reference](#what-counts-as-a-reference) lists the forms it
recognizes.

## The plan and the confirmation

gc prints a plan before it deletes anything. The plan lists every item with
its key, or its tag and digest, its size and its age, followed by the byte
totals. It also names the region.

| Situation | What happens |
| --- | --- |
| `--dry-run` | The plan is printed. Nothing is deleted. |
| Interactive run | A `Continue? (y/N)` prompt, default no. |
| `--yes` | Deleted without a prompt. |
| No terminal and no `--yes` | Refused with `NON_INTERACTIVE_CONFIRM`. |
| Nothing to collect | An info line and exit `0`, with no prompt. |

If any item fails to delete, the run ends with an error. gc does not report
success while objects remain.

> [!NOTE]
> "Nothing to collect" includes the account's response placeholders and wait
> condition signal objects. A cron
> job that runs a bare `cdkd gc` in an idle-looking account can still find
> some and be refused. Pass `--yes` to collect, or `--dry-run` to report only.

## Guards

gc deletes data, so it stops or keeps the item whenever something is unclear.

- **A stack is locked.** Any stack lock in the state bucket aborts the run,
  and gc lists the locked stacks. A deploy in progress may have published
  assets that its state does not record yet.
- **A deploy or rollback ran during the scan.** gc lists the state bucket
  before and after reading it. A lock seen in either listing, or a state file or
  rollback journal that appeared, disappeared or was rewritten in between,
  aborts the run (`GC_LOCKED` for a lock alone, else `GC_STATE_CHANGED`): such a
  run can move an asset between a
  stack's state and its journal while gc reads them. Run gc again.
- **Another gc or a deploy ran during the prompt.** After the confirmation and
  before deleting, gc marks the region's deletion window `running` in the state
  bucket (see [Deploys that use the storage](#deploys-that-use-the-storage)). A
  second gc or [`cdkd bootstrap --destroy`](cli-bootstrap-teardown.md) whose
  marker was renewed recently refuses the run (`GC_CONCURRENT_RUN`). gc then lists the
  state bucket again and compares it with the scan's listing, so a deploy that
  started or finished while the prompt waited aborts the run, as above. Last,
  gc lists its candidates again and keeps any one uploaded again since the plan.
- **A state file cannot be read.** A state file or rollback journal that is
  not valid JSON aborts the run, because gc cannot know what that file
  references.
- **An item is recent.** gc keeps an object or image newer than
  `--older-than`, even when it is unreferenced. This protects publishes in
  progress and the assets a recent rollback may need.
- **The bucket belongs to someone else.** Every S3 call names the expected
  bucket owner. gc refuses a bucket that this account does not own, and never
  empties it.
- **cdkd may not own the storage.** Before it lists anything, gc refuses a
  marker that names the state bucket (`ASSET_STORAGE_NOT_OWNED`). For a
  CDK-shaped name it asks CloudFormation (`cloudformation:DescribeStackResources`,
  and the bucket's `aws:cloudformation:*` tags) and refuses only when a stack
  owns the storage, or with `ASSET_STORAGE_OWNERSHIP_UNREAD` when it cannot ask. When the marker records cdkd's
  `cdkd:asset-storage` tag (storage bootstrapped by this version), gc reads the
  tag and refuses if it is missing, or `ASSET_STORAGE_OWNERSHIP_UNREAD` if
  `s3:GetBucketTagging` / `ecr:DescribeRepositories` /
  `ecr:ListTagsForResource` is denied. A marker from an
  earlier cdkd is trusted and needs no extra permission. See
  [Existing storage and ownership](cli-bootstrap.md#existing-storage-and-ownership).

### Edge cases

- **Lambda packages stored by reference.** A function or layer version
  deployed with `S3ObjectStorageMode: REFERENCE` has Lambda read its package
  from the asset bucket instead of keeping a copy. A version that state no
  longer records, such as a retained function version or an earlier layer
  version, can then still depend on an object gc counts as unreferenced. Keep
  `--older-than` above the age of any such version you still invoke.

- **How age is measured.** gc reads an object's `LastModified` and an image's
  `imagePushedAt`. A missing timestamp counts as new, and an item exactly at
  the cutoff is kept.
- **A region with no asset storage.** The lock check runs before gc reads the
  region's bootstrap marker, so it applies in such a region too.

### Deploys that use the storage

A deploy uploads its assets, or finds them already in the storage, and takes
its stack lock only after publishing every asset. gc can scan in between, see
an asset as unreferenced and delete it, even one the deploy just uploaded when
`--older-than` is short. The deletion window closes that gap:

| Step | gc | The deploy |
| --- | --- | --- |
| Before deleting | Writes `_cdkd-gc/<region>.json` in the state bucket as `running`, refusing a second live run. | — |
| While deleting | Renews the marker between delete batches, and stops deleting before the marker could look abandoned. | Waits while the marker is `running` and was renewed recently. |
| After deleting | Writes the marker `done`, also when the run fails, and removes its earlier versions. When a call timed out, S3 may still complete it, so the marker stays `running` and ends after 5 minutes instead. | Checks again that each asset it uses still exists. |

Every deploy that uses the region's cdkd asset storage reads the marker with
one request beside its state read. A deploy with no asset there makes no
extra call. The deploy compares the marker's times with S3's own clock, read
from the response's `Date` header, so a skewed local clock cannot shorten the
wait. Where a response carries no `Date` header, the local clock is used.

gc and `bootstrap --destroy` abort any one S3 or ECR call that takes over 30
seconds, and stop deleting once their last renewal is too old for a call to
finish before the marker could look abandoned.

- **An asset is gone.** The deploy refuses before it provisions anything
  (`ASSET_DELETED_BY_GC`). Running the deploy again uploads the asset.
- **The marker cannot be read.** The deploy keeps waiting while a run it saw
  is still deleting. Otherwise it reads the marker again a few times, then
  refuses (`ASSET_STORAGE_GC_MARKER_UNREADABLE`).
- **Reading the marker is denied.** The deploy warns once per region and
  continues without the wait or the check, so it has no protection against a
  concurrent gc there. Grant `s3:GetObject` on
  [`_cdkd-gc/*`](state-management-backup-and-security.md#a-policy-scoped-to-one-state-prefix),
  and `s3:ListBucket` on the bucket (without it a missing marker reads as denied
  too), to turn the check on. The warning appears once per run.
- **A run died.** A marker left `running` and not renewed for 5 minutes
  counts as ended, and the deploy checks its assets.
- **Ctrl-C while waiting.** The deploy stops within a second, a marker read
  in flight included, and releases its stack lock.

## Which region is collected

gc collects one region per run. The region is the first of `--region`,
`AWS_REGION`, `AWS_DEFAULT_REGION`, your profile's region and `us-east-1`.

gc finds the asset bucket and repository through the region's **bootstrap
marker**, the file in the state bucket where `cdkd bootstrap` recorded their
names. Custom names therefore work.

| The region's marker | What gc does |
| --- | --- |
| Present | Collects the asset storage it names, then the placeholders and signal objects. |
| Absent | Says the region has no asset storage, then still collects the placeholders and signal objects. |
| Corrupt: unparseable, or naming an invalid bucket or repository | Stops before collecting anything. The error names the remedy. |

### Edge cases

- **A region inferred from your profile.** When asset storage already exists
  in another region, gc uses that region and says so. See
  [An inferred region yields to existing asset storage](cli-reference-region.md#an-inferred-region-yields-to-what-already-exists).
- **An upper-cased region.** gc lower-cases the region before use. It looks
  the marker up under the lower-case key first and under the spelling you
  passed second, so `--region US-EAST-1` finds a marker written under either.

## What counts as a reference

gc looks for references in each resource's recorded properties and
attributes, and in the stack's outputs. In the state file those are the
`properties`, `observedProperties`, `attributes` and `outputs` fields. A
pending rollback journal is read whole. An asset is protected when it appears
there in any of these forms:

| Form | Example |
| --- | --- |
| A bucket and key pair | Lambda `Code: { S3Bucket, S3Key }`, or `{ Bucket, Key }` |
| Any object holding the asset bucket name as a value | Every sibling string in that object is protected. |
| An `s3://` URI | `s3://cdkd-assets-123456789012-us-east-1/<hash>.zip` |
| An S3 `https://` URL, virtual-hosted or path style | Query strings are ignored. |
| An ECR image URI | By `:tag`, by `@sha256:digest`, or both |
| A content-addressed `<sha256>.<ext>` token anywhere in a string | Protects keys embedded in joined lists. |
| Any of the above inside a base64 value, one level deep | EC2 or Auto Scaling `UserData` that fetches an asset at boot |

gc recognizes URLs and image URIs for every AWS partition, and ECR hosts in
their FIPS and dual-stack forms as well.
[`cdkd gc` internals](cli-gc-internals.md) has the exact matching rules.

### Known limitation

A multi-architecture image, or an image with attestations, is stored as an
index that points at child manifests. References point at the index, so an
untagged child manifest is not protected on its own.

cdkd publishes single-manifest images, so this affects only images that you
pushed into the cdkd repository by hand. Keep those out of the repository, or
reference them by digest from a deployed stack.

## Custom-resource response placeholders

A response placeholder is a small object that cdkd leaves in the state bucket
for a custom resource handler to write its answer into. gc deletes the ones
that a deploy abandoned.

Before cdkd invokes a custom resource handler, it writes an empty object to
`custom-resource-responses/{requestId}.json` in the state bucket. The handler
writes its response there through a pre-signed URL, and cdkd deletes the
object afterwards. Three things leave one behind:

- a deploy that was interrupted between the write and the cleanup, by
  {kbd:ctrl+c}, SIGTERM or a cancelled CI job;
- an error on a path that does not reach the cleanup;
- a handler response that arrives after cdkd stopped polling.

The last case matters most, because the leftover object then holds the
handler's response data and not an empty body.

Every `cdkd gc` run collects the placeholders older than `--older-than`. They
appear in the plan marked `[abandoned custom-resource response]`, and
`--dry-run` and the confirmation prompt cover them.

This and the [wait condition signal objects](#wait-condition-signal-objects)
are the only places where gc deletes from the state bucket. Everywhere else it
only reads the bucket.

### What the collection covers

- **The whole account.** Placeholder keys carry no region, so any run collects
  the placeholders written by deploys into every region.
- **Only keys of the form `cdkd-{epoch}-{suffix}.json`.** A stack deployed
  with `--state-prefix custom-resource-responses` keeps its `state.json`.
- **Only the default response prefix.** gc cannot discover a non-default one,
  so it leaves those objects alone.

A deploy in progress is safe. The lock guard stops the run while any stack is
locked, and the age guard applies to the placeholder's own write time.

### Earlier versions of a collected placeholder

The state bucket is versioned, so a plain delete leaves the object's body
readable by version id. gc therefore removes the older versions of each key it
collects, after it deletes the key. It does so even when the collection partly
failed.

Two situations limit that cleanup:

- **Missing permissions.** Without `s3:ListBucketVersions` or
  `s3:DeleteObjectVersion` on the state bucket, the collection still
  succeeds. gc prints a warning that counts and names the affected keys and
  names the two permissions. The bodies stay readable by version id.
- **A replicated state bucket.** The replication destination keeps its own
  copies. gc warns when it detects this.

The least-privilege policy is under
[State backup and bucket security](state-management-backup-and-security.md#iam-actions-cdkd-needs-on-the-bucket), and
[S3 replication keeps copies cdkd cannot delete](state-management-backup-and-security.md#s3-replication-keeps-copies-cdkd-cannot-delete)
covers the replicated case.

## Wait condition signal objects

An `AWS::CloudFormation::WaitConditionHandle` is a pre-signed URL for one key,
`wait-condition-signals/{logicalId}-{uuid}.json`, in the state bucket. Each
signal sent to it is a new version of that key. Deleting the handle deletes
the key, so gc collects the ones whose handle left state without that delete:

- a deploy that was interrupted between the handle's creation and its state
  write;
- `cdkd orphan`, `cdkd state orphan` or a `cdkd rollback --orphan` of the
  handle;
- a handle delete whose cleanup of the key failed with a warning.

Every `cdkd gc` run collects a key that matches all three rules below. They
appear in the plan marked `[orphaned wait condition signal, all versions]`,
and `--dry-run` and the confirmation prompt cover them.

| Rule | Detail |
| --- | --- |
| Key shape | Exactly `{logicalId}-{uuid}.json` under the prefix. Any other key is kept. |
| Age | The key's current version is older than `--older-than`. |
| Unreferenced | No handle in any state file or `retained.json` in the bucket points at it. |

gc deletes each collected key with all its earlier versions and its delete
marker, since the prefix has no lifecycle rule to expire them. The plan's byte
total counts current versions only.

### What counts as a handle reference

gc reads every state file in the bucket, under any `--state-prefix`, nested
stacks included. A handle protects its key from any of these places:

- the stack's resources;
- its `orphans`, the resources a rollback kept;
- its `supersededResources`, the replaced copies still waiting for deletion;
- the `retained.json` that `cdkd destroy` writes for kept resources.

A state file gc cannot walk aborts the run with `GC_STATE_UNREADABLE`, and
nothing is deleted. That covers a file that is not valid JSON and one whose
resource lists are malformed.

### A deploy in progress

A deploy in progress is safe. The lock guard stops the run while any stack is
locked. A handle's signal URL is valid for at most 12 hours, so a key older
than `--older-than` belongs to a handle created long before this run. gc also
checks the locks again after reading the state files.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The plan was printed (`--dry-run`), nothing was collectable, the prompt was declined, or every candidate was deleted. |
| `1` | Hard error: a refusal below, or an auth or AWS failure. |

| Refusal | When |
| --- | --- |
| `GC_LOCKED` | A stack in the state bucket holds an active lock, before or right after gc's scan, or after the prompt. Wait for it, or clear a stale one with [`cdkd force-unlock`](cli-force-unlock.md). |
| `GC_STATE_CHANGED` | A deploy or rollback ran while gc scanned the state bucket or waited at the prompt. Nothing was deleted; run gc again. |
| `GC_CONCURRENT_RUN` | Another `cdkd gc` or `cdkd bootstrap --destroy` is deleting from this region's asset storage. Run gc again once it finished. |
| `GC_STATE_UNREADABLE` | A state file or rollback journal is not valid JSON, or a wait condition sweep cannot walk it, so its references cannot be read. Repair or remove it, then run again. |
| `ASSET_STORAGE_FOREIGN_BUCKET` | The asset bucket exists but is not owned by this account, or access is denied. Nothing is touched. |
| `ASSET_STORAGE_NOT_OWNED` / `ASSET_STORAGE_OWNERSHIP_UNREAD` | cdkd cannot show it owns the storage the marker names (see [Guards](#guards)). Nothing is listed or deleted. |
| `GC_DELETE_FAILED` | One or more objects or images could not be deleted. |
| `NON_INTERACTIVE_CONFIRM` | The confirmation prompt was reached without a terminal. Pass `-y` / `--yes`, or `--dry-run` to report only. |
| Corrupt bootstrap marker | The region's marker exists but does not parse, or names an invalid bucket or repository. The error names the remedy. |

[Exit codes](cli-reference-exit-codes.md) has the table for every command.

## Related

- [`cdkd bootstrap`](cli-bootstrap.md): creates the storage this command collects
- [`cdkd rollback`](cli-rollback.md): the replay whose pending journal gc reads for asset references
- [State Store](state-management.md): the state bucket, its layout and the least-privilege policy
- [CLI Reference](cli-reference.md): every command and the shared options
