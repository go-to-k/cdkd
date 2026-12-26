---
title: cdkd bootstrap
description: "Create the cdkd state bucket and per-region asset storage with cdkd bootstrap, and tear a region's asset storage down with --destroy."
---

# cdkd bootstrap

`cdkd bootstrap` creates the AWS resources cdkd needs in an account: an S3
bucket for stack state, and per-region storage for the file and container
assets your stacks publish. Run it once per account. With `--destroy` it
removes a region's asset storage again.

```bash
# state bucket + asset storage for the region
cdkd bootstrap

# asset storage for another region
cdkd bootstrap --region us-west-2

# state bucket only
cdkd bootstrap --no-assets

# a custom asset bucket name
cdkd bootstrap --asset-bucket my-org-cdkd-assets

# encrypt the state bucket with your KMS key (also on an existing bucket)
cdkd bootstrap --state-kms-key-id alias/cdkd-state

# encrypt the region's asset bucket with your KMS key
cdkd bootstrap --bootstrap-kms-key-id alias/cdkd-assets

# remove that region's asset storage
cdkd bootstrap --destroy --region us-west-2
```

You do not have to bootstrap every region by hand. The first `cdkd deploy`
into a region [creates its asset storage](#auto-create-on-first-deploy).

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `--region <region>` | see below | Region to bootstrap, or to tear down with `--destroy`. |
| `--state-bucket <bucket>` | `cdkd-state-{accountId}` | Name of the state bucket to create. |
| `--no-assets` | off | Skip the asset storage: no asset bucket, ECR repository or marker. |
| `--asset-bucket <name>` | `cdkd-assets-{accountId}-{region}` | Custom asset bucket name, recorded in the region's marker. |
| `--container-repo <name>` | `cdkd-container-assets-{accountId}-{region}` | Custom container-asset ECR repository name, recorded in the region's marker. |
| `--adopt-existing-asset-storage` | `false` | Take an existing asset bucket / repository that cdkd cannot prove it owns, and tag it as cdkd's. See [Existing storage and ownership](#existing-storage-and-ownership). |
| `--adopt-existing-state-bucket` | `false` | With `--force` or `--state-kms-key-id`: reconfigure an existing state bucket that holds objects cdkd did not write, and tag it as cdkd's. See [An existing state bucket](#an-existing-state-bucket). |
| `--state-kms-key-id <key>` | SSE-S3 | Encrypt the state bucket with this KMS key. See [Encrypt the state bucket with a KMS key](#encrypt-the-state-bucket-with-a-kms-key). |
| `--bootstrap-kms-key-id <key>` | SSE-S3 | Encrypt the region's asset bucket with this KMS key (the AWS CDK CLI's flag name). See [Encrypt the asset bucket with a KMS key](#encrypt-the-asset-bucket-with-a-kms-key). |
| `--force` | `false` | Create: reconfigure existing buckets and repository. Destroy: skip the check for stacks that still use the storage. |
| `--destroy` | `false` | Tear down the region's asset storage. |
| `--include-state-bucket` | `false` | With `--destroy`: also delete the state bucket. |
| `--include-foreign-objects` | `false` | With `--destroy --include-state-bucket`: also delete objects in the state bucket that cdkd did not write. See [Deleting the state bucket](cli-bootstrap-teardown.md#deleting-the-state-bucket). |
| `--state-prefix <prefix>` | `cdkd` | The state prefix your stacks use. Only the state bucket's ownership check reads it: older region-less state files under it count as cdkd's. |
| `-y`, `--yes` | `false` | Skip the teardown confirmation. |
| `--profile <profile>` | | AWS profile. |
| `--role-arn <arn>` | `CDKD_ROLE_ARN` | IAM role to assume for AWS API calls. |
| `--verbose` | `false` | Debug-level logging. |

The region is the first of `--region`, `AWS_REGION`, `AWS_DEFAULT_REGION`,
your profile's region and `us-east-1`. Name it explicitly. The region decides
which marker cdkd writes, so a bootstrap that lands in the wrong region opts
that region in. [Region resolution](cli-reference-region.md) has the full
rules.

## What bootstrap creates

| Resource | Default name | Scope |
| --- | --- | --- |
| State bucket | `cdkd-state-{accountId}` | One per account |
| Asset bucket | `cdkd-assets-{accountId}-{region}` | One per region |
| Container-asset ECR repository | `cdkd-container-assets-{accountId}-{region}` | One per region |
| Bootstrap marker | `s3://{stateBucket}/cdkd-bootstrap/{region}.json` | One per region |

cdkd configures them as follows:

- The state bucket is versioned, encrypted with SSE-S3, S3's default (or the
  [`--state-kms-key-id`](#encrypt-the-state-bucket-with-a-kms-key) key), and has
  a bucket policy that admits this account only.
- The state bucket has a lifecycle rule,
  `cdkd-custom-resource-responses-expiration`, for objects under
  `custom-resource-responses/cdkd-1`. A custom resource's handler writes its
  response there, `Data` included. cdkd deletes each response once it has
  read it, so the rule only removes responses left behind by an interrupted
  run. The current version expires after one day, and the version that
  leaves behind is deleted one day later. S3 rounds each step up to the next
  midnight UTC.
- The asset bucket is encrypted with SSE-S3 (or the
  [`--bootstrap-kms-key-id`](#encrypt-the-asset-bucket-with-a-kms-key) key)
  and has the same account-only policy. It is not versioned. It aborts incomplete multipart uploads one day
  after they start, as the CDK bootstrap bucket does, so the parts of an
  interrupted upload of a file asset over 5 MiB do not accumulate. On an
  existing bucket `cdkd bootstrap` adds the rule and keeps every rule already
  there; without the lifecycle permissions it warns and carries on.
- The ECR repository has immutable tags.

The **bootstrap marker** is a small file in the state bucket that records the
names of a region's asset bucket and ECR repository. A region that has a
marker is opted in to cdkd-owned asset storage. cdkd writes the marker last,
so a crash partway through a bootstrap leaves the region not opted in.

To see which regions are opted in, run `cdkd state info`. It reports them on
its `Asset storage:` line, or in the `assetStorage` field of its JSON output.

## Encrypt the state bucket with a KMS key

`--state-kms-key-id` sets the state bucket's default encryption to SSE-KMS with
your key, with an S3 Bucket Key to keep KMS requests low (an existing bucket
keeps its DSSE-KMS and Bucket Key settings). cdkd never creates the key.

```bash
cdkd bootstrap --state-kms-key-id alias/cdkd-state
cdkd bootstrap --state-kms-key-id arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab
```

| Rule | Detail |
| --- | --- |
| Accepted values | A key id, key ARN, alias name or alias ARN |
| Key requirements | An enabled, customer managed, symmetric encryption key in the state bucket's region; anything else is refused before any bucket change |
| Recorded value | The key ARN, so pointing the alias at another key later does not change the bucket |
| Existing bucket | Applied without `--force`; the bucket's other settings stay as they are. A DSSE-KMS bucket stays DSSE-KMS, and an SSE-KMS bucket keeps its Bucket Key setting |
| Existing state | Each object keeps its encryption until cdkd next writes it; earlier object versions keep theirs |
| Asset bucket | Not affected; use [`--bootstrap-kms-key-id`](#encrypt-the-asset-bucket-with-a-kms-key) |

Without `--state-kms-key-id`, cdkd writes no default encryption: a bucket it
creates keeps S3's own SSE-S3 default, and a re-run, with or without
`--force`, leaves an existing bucket's default as it is, so a KMS key you set
yourself stays.
To go back to SSE-S3, set the default encryption with
`aws s3api put-bucket-encryption`.

### Permissions for a KMS-encrypted state bucket

| Who | Needs on the key |
| --- | --- |
| An identity that runs cdkd commands against the bucket | `kms:GenerateDataKey` and `kms:Decrypt` (most commands write a lock or a record) |
| A role that only reads it, such as the one a cross-account `Fn::GetStackOutput` assumes | `kms:Decrypt` |
| `cdkd bootstrap --state-kms-key-id` | `kms:DescribeKey`, and `s3:GetEncryptionConfiguration` on the bucket (read before the key is set) |

Grant them in the key policy, or in IAM policies when the key policy
delegates to IAM. A key in another account must admit these identities in its
key policy. A custom resource's handler that writes its response into the
state bucket needs nothing on the key: it writes through a URL cdkd signed,
so the request runs with the permissions of the identity running cdkd.
The [bucket policy](state-management-backup-and-security.md#iam-actions-cdkd-needs-on-the-bucket)
grants no KMS permissions.

## Encrypt the asset bucket with a KMS key

`--bootstrap-kms-key-id` sets the region's cdkd asset bucket to SSE-KMS with
your key. It is the counterpart of `cdk bootstrap --bootstrap-kms-key-id` for
the CDK staging bucket, and follows the same rules as
[`--state-kms-key-id`](#encrypt-the-state-bucket-with-a-kms-key): the same
accepted values and key checks (in the bootstrap region), the key ARN
recorded, applied to an existing bucket without `--force`, DSSE-KMS and the
Bucket Key setting kept, and no default written without the flag. cdkd never
creates the key and never edits its key policy.

```bash
cdkd bootstrap --region us-west-2 --bootstrap-kms-key-id alias/cdkd-assets
```

It cannot be combined with `--no-assets` or `--destroy`, and it is refused
when the asset bucket is also the state bucket (use `--state-kms-key-id` for
that one). Assets already in the bucket keep their encryption: a deploy skips
an asset that is already there, so only assets uploaded after the switch use
the key. An asset uploaded under an earlier key stays under that key, so keep
`kms:Decrypt` on the earlier key while a deploy may reuse such an asset. A deploy makes
no extra AWS call: uploads send no encryption header, so S3 applies the
bucket's default. A deploy into a region whose asset storage is
[created on first deploy](#auto-create-on-first-deploy) gets SSE-S3; run
`cdkd bootstrap --bootstrap-kms-key-id` there to switch it.

### Who reads assets, and needs the key

Every identity that reads an asset object needs `kms:Decrypt` on the key, and
the identity that uploads needs `kms:GenerateDataKey` (and `kms:Decrypt` for a
multipart upload of a file over 5 MiB).

| Reader | Whose permissions read the object |
| --- | --- |
| `cdkd deploy` / `cdkd publish-assets` uploading assets | The identity running cdkd |
| Lambda functions and layers (`CreateFunction`, `UpdateFunctionCode`, `PublishLayerVersion` from S3) | The identity running cdkd |
| Definitions cdkd fetches itself: Step Functions `DefinitionS3Location`, API Gateway `BodyS3Location`, AppSync schema and code locations, CodeCommit initial code | The identity running cdkd |
| Other resources created through Cloud Control with an S3 location property | The identity running cdkd, or the role the resource names |
| Glue job scripts, CodeBuild sources, `BucketDeployment`, and anything that reads assets at run time (EC2 user data, EMR steps) | That resource's role |
| ECS task definition environment files | The task execution role |
| Nested-stack templates | Nobody: cdkd reads them from `cdk.out` |

The simplest key policy is the one the CDK bootstrap template uses for its
own key: allow `kms:Decrypt`, `kms:Encrypt`, `kms:ReEncrypt*`,
`kms:GenerateDataKey*` and `kms:DescribeKey` to every principal of the
account, through S3 only:

```json
{
  "Sid": "AllowAccountUseThroughS3",
  "Effect": "Allow",
  "Principal": { "AWS": "*" },
  "Action": ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"],
  "Resource": "*",
  "Condition": {
    "StringEquals": {
      "kms:CallerAccount": "123456789012",
      "kms:ViaService": "s3.us-west-2.amazonaws.com"
    }
  }
}
```

This statement covers calls made through S3 only. `cdkd bootstrap
--bootstrap-kms-key-id` calls KMS directly, so the identity running it also
needs `kms:DescribeKey` on the key outside that condition (for example from
the key policy's statement that enables IAM policies), plus
`s3:GetEncryptionConfiguration` and `s3:PutEncryptionConfiguration` on the
asset bucket.

To limit decryption further, grant the key to the identities in the table by
name instead; a role your stack creates (a Glue job's, a `BucketDeployment`
handler's) then needs its own grant, which CDK does not add for a key it does
not know.

## Asset destinations after opt-in (cdkd-assets mode)

Whether a region has a marker decides where a deploy publishes its assets.

```text diagram=cli-asset-destinations
        Read the region's bootstrap marker
        cdkd-bootstrap/{region}.json
                |
       +--------+-----------------------+
       | no marker                      | marker exists
       v                                v
  Offer to create the     created     cdkd-owned storage
  asset storage         ----------->  (asset bucket + ECR repository,
  (cdkd deploy only)                   collected by cdkd gc)
       |
       | declined, failed, or opted out
       v
  Legacy mode
  (CDK bootstrap bucket + repository,
   within reach of cdk gc)
```

| Mode | When | Where assets go |
| --- | --- | --- |
| **cdkd-assets mode** | The region has a marker | The cdkd-owned asset bucket and ECR repository |
| **Legacy mode** | The region has no marker | The destinations in the app's asset manifest, unchanged |

In legacy mode, a deploy prints a one-line notice that names the region and
`cdk gc`.

### What cdkd redirects in cdkd-assets mode

A CDK app writes its asset destinations into its asset manifest, and by
default they are the CDK bootstrap bucket and repository. In cdkd-assets mode,
cdkd redirects those default destinations for this account and region:
`cdk-<qualifier>-assets-...` and `cdk-<qualifier>-container-assets-...`.

cdkd also rewrites the references to them in the template, so that resources
point at the storage the assets went to. Examples are `Code.S3Bucket`,
`Code.ImageUri`, `s3.Asset` URLs in environment variables, and a nested
stack's `TemplateURL`. The object key and the image tag are content hashes,
and they do not change.

cdkd never redirects storage you chose yourself. That covers a custom
`fileAssetsBucketName` or `imageAssetsRepositoryName`, the staging buckets of
`AppStagingSynthesizer`, and destinations in another region.

### What each command does in cdkd-assets mode

- **`deploy`** redirects publishes and rewrites templates, nested stacks
  included. It fails any resource whose resolved properties still name CDK
  bootstrap storage.
- **`diff`**, with or without `--recursive`, rewrites the template, so that
  the plan matches what deploy will do.
- **`import`** rewrites the template, but records the original references in
  state.
- **`publish-assets`** redirects. When no state bucket resolves, it falls back
  to legacy mode and prints an info line.
- **`synth`** and **`export`** do not rewrite. `synth` prints the app's
  template, and `export` returns the stack to CloudFormation.
- **`destroy`**, **`state`**, **`drift`** and **`events`** work from state and
  are unchanged.

### The first deploy after a region opts in

The first deploy after a region opts in updates every resource that has an
asset. It is an ordinary in-place update that points `Code` or `Image` at cdkd
storage. The content is the same and nothing is replaced.

The first deploy after a `cdkd import` shows the same update, because `import`
recorded the original references.

### Keeping CDK bootstrap destinations

`--use-cdk-bootstrap-assets` publishes to the CDK bootstrap destinations for
one run, even when the region is opted in. It also suppresses the legacy-mode
notice. `deploy`, `diff`, `import` and `publish-assets` accept it. Use it for
an app that is deployed through both CloudFormation and cdkd during a
migration.

```bash
cdkd deploy MyStack --use-cdk-bootstrap-assets
```

To set it for an app, put this in `cdk.json`:

```json
{
  "context": {
    "cdkd": { "useCdkBootstrapAssets": true }
  }
}
```

### Stacks that use `LegacyStackSynthesizer`

A stack synthesized with `LegacyStackSynthesizer` has no asset manifest. Its
assets are described in the stack's metadata, and the template declares
`AssetParameters...` parameters with no default. cdkd publishes those assets
and supplies the parameters, as the AWS CDK CLI does.

| Asset | Where cdkd publishes it |
| --- | --- |
| File or directory, cdkd-assets mode | The cdkd-owned asset bucket, keyed by content hash like any other asset |
| File or directory, legacy mode | The `BucketName` output of the `CDKToolkit` stack, under `assets/` |
| Docker image | The repository the synthesizer names (`aws-cdk/assets` by default), created when missing |

A repository other than the default `aws-cdk/assets` prints the same warning
as an unrecognized destination in an asset manifest. A stack whose legacy
assets are all images reads no asset storage and needs no bucket. Under
`--dry-run`, a region whose asset storage the real deploy would create shows
the cdkd bucket that deploy will use.

In legacy mode the asset bucket comes from the `CDKToolkit` stack, so a custom
qualifier or bucket name is found. A toolkit stack under another name is not:
run `cdkd bootstrap` to publish to cdkd-owned storage instead. `deploy`,
`diff`, `import`, `export`, `refactor` and `publish-assets` all supply the same
parameter values, and `--skip-assets` still supplies them.

### Why cdkd owns its asset storage

`cdk gc` decides which assets are in use by scanning CloudFormation stack
templates. A stack that cdkd deployed has no CloudFormation stack. Its assets
in the CDK bootstrap bucket therefore look unreferenced to `cdk gc`, and
`cdk gc` deletes them.

Storage that cdkd owns is out of `cdk gc`'s reach, and
[`cdkd gc`](cli-gc.md) collects it by reading cdkd's own state files. The
[asset-storage design note](design/1002-cdkd-asset-storage.md) has the full
reasoning.

## Auto-create on first deploy

When `cdkd deploy` runs in a region that has no marker, it offers to create
the asset bucket, the ECR repository and the marker, the same way
`cdkd bootstrap` does.

| Situation | What happens |
| --- | --- |
| Interactive run | One prompt per region (`[Y/n]`, default yes). |
| `--yes`, or no terminal | Created at once, with an info line. |
| `--aws-emulator` | Created at once, with an info line. No prompt. |
| Prompt declined, or creation failed | The deploy continues in legacy mode with a warning. |
| `--dry-run` | Nothing is created. |
| `--use-cdk-bootstrap-assets` | Nothing is created, and the marker is not read. |

To opt out, pass `--no-auto-asset-storage`, or set
`context.cdkd.autoAssetStorage: false` in `cdk.json`.

Only `deploy` creates storage. `diff`, `import` and `publish-assets` never
create asset storage. Auto-create always uses the default names, so custom
names need an explicit `cdkd bootstrap`.

## Bootstrap in AWS Emulator

The AWS Emulator target is experimental; see
[Develop Locally with AWS Emulator](aws-emulator.md).

AWS Emulator keeps everything in memory, so each emulator start begins with
no state bucket. Under `--aws-emulator`, `cdkd deploy` and `cdkd import`
create the state bucket themselves when the emulator has none, configured the
same way `cdkd bootstrap` configures it, and print one info line. `deploy`
then creates the asset storage for each stack's region without a prompt (see
the table above). So after starting the emulator, `cdkd deploy
--aws-emulator` is enough. `--dry-run` creates nothing, so on an emulator with
no state bucket it stops and says that a deploy without `--dry-run` creates
it; so do the commands that only read state, such as `cdkd state list`.
`cdkd bootstrap --aws-emulator` still works, and is needed for custom
asset-storage names.

Against real AWS nothing changes: a missing state bucket still stops the
command with a pointer to `cdkd bootstrap`.

## Custom asset-storage names

`--asset-bucket` and `--container-repo` replace the default names.

```bash
cdkd bootstrap --region us-west-2 \
  --asset-bucket my-org-cdkd-assets-usw2 \
  --container-repo my-org/cdkd-container-assets
```

There are two reasons to use them. An organization's naming policy may require
a particular shape. And S3 bucket names are global, so another account can
take the predictable default name before you do.

cdkd validates the names before any AWS call:

| Name | Rule |
| --- | --- |
| S3 bucket | 3-63 characters of lowercase letters, digits, dots and hyphens, starting and ending with a letter or digit. |
| ECR repository | 2-256 characters of lowercase letters and digits, optionally separated by single `.`, `_`, `-` or `/`, with no leading, trailing or doubled separator. |

cdkd writes the names into the region's marker, and every command reads them
from the marker afterwards. Three things follow from that:

- Running `cdkd bootstrap` again with no name flags keeps the names in the
  marker.
- Bootstrapping again with names that differ from the marker is refused with
  `ASSET_STORAGE_NAME_CONFLICT`. Run `cdkd bootstrap --destroy` for the region
  first.
- Passing a name flag with `--no-assets` or `--destroy` is refused. Teardown
  reads the names from the marker.

### Existing storage and ownership

`cdkd gc` deletes every object and image no cdkd stack references, and
`cdkd bootstrap --destroy` deletes the whole bucket and repository. So cdkd
takes an asset bucket or repository that already exists only when it can tell
the storage is its own:

- it has cdkd's default name (`cdkd-assets-…` / `cdkd-container-assets-…`),
- the region's marker already names it (storage an earlier `cdkd bootstrap`
  set up keeps working with no action),
- it carries the tag `cdkd:asset-storage=true`, which cdkd puts on every bucket
  and repository it creates, or
- you pass `--adopt-existing-asset-storage`.

Otherwise bootstrap refuses with `ASSET_STORAGE_NOT_OWNED` before it changes
anything. Pass the flag only for storage that holds nothing but cdkd assets;
with `--force`, an adopted bucket's policy and public access block are
replaced. cdkd tags the storage it takes, merging the tag into the bucket's
existing tags. Tagging needs `s3:GetBucketTagging` / `s3:PutBucketTagging` and
`ecr:TagResource`; without them cdkd warns and carries on, and the marker stays
the record of ownership.

A name with the shape of AWS CDK bootstrap storage (`cdk-<qualifier>-assets-…`,
`cdk-<qualifier>-container-assets-…`, `cdk-hnb659fds-…`,
`cdktoolkit-stagingbucket-…`) is refused as a new name, flag or not, for
`--asset-bucket` and `--container-repo`. So is an asset
bucket that is also the state bucket. To keep publishing to CDK bootstrap
storage, bootstrap with `--no-assets`.

An earlier cdkd may have created storage under such a name, so when the
region's marker already names a CDK-shaped bucket or repository, `cdkd
bootstrap`, `cdkd gc` and `cdkd bootstrap --destroy` ask CloudFormation
instead. They refuse only when a stack owns it: `DescribeStackResources` finds
it, or the bucket carries an `aws:cloudformation:*` tag. Otherwise everything
works as before. This check needs `cloudformation:DescribeStackResources`
(and `s3:GetBucketTagging` for the bucket), runs only for CDK-shaped names,
and refuses with `ASSET_STORAGE_OWNERSHIP_UNREAD` when it cannot be made.
Deploys never run it.

A stack deleted with its bucket retained still counts. `DescribeStackResources`
keeps listing the resource (as `DELETE_SKIPPED`) for 90 days, and the
`aws:cloudformation:*` tags stay on the bucket. So a marker naming such a
bucket stays refused. Delete the marker object (the refusal prints the
command), bootstrap cdkd storage under another name, and empty and delete the
retained bucket yourself if you no longer need it. `--adopt-existing-asset-storage`
does not take a bucket or repository carrying `aws:cloudformation:*` tags
either; it reads them from the tag listing it already makes, and refuses when
that listing is denied (grant `s3:GetBucketTagging` / `ecr:ListTagsForResource`).

`cdkd gc` and `cdkd bootstrap --destroy` check ownership before they list or
delete anything. A marker written by this cdkd records whether the tag is on
the storage; when it is, they read the tag, which needs `s3:GetBucketTagging`
and `ecr:DescribeRepositories` / `ecr:ListTagsForResource`, and refuse when it
is missing or cannot be read.
A marker written by an earlier cdkd is trusted as it is and needs no new
permission. A marker that names the state bucket, or storage a CloudFormation
stack owns, is refused; delete the marker object itself (the refusal prints
the command), not with `--destroy`. Deploys never read the tag.

### Edge cases

- **The asset bucket name is owned by another account.** cdkd refuses. Every
  S3 call on the asset bucket also passes `ExpectedBucketOwner`.
- **The bucket is yours but in another region.** cdkd refuses with
  `ASSET_STORAGE_FOREIGN_REGION_BUCKET`, and `--force` does not override it.
  You can reach this by bootstrapping two regions under one custom bucket
  name, because a custom name carries no region.
- **The asset bucket or repository was deleted while the marker exists.**
  Deploys fail with a hint to bootstrap again. cdkd does not fall back to CDK
  bootstrap storage.
- **The marker names a bucket or repository that the rules above reject.**
  cdkd treats such a marker as malformed. Running `cdkd bootstrap` again
  warns, says what the marker recorded, and rewrites it with the default
  names. Every other command refuses the marker.

## The `NoEcho` value MAC key

Bootstrap does not create a KMS key. A deploy creates the `NoEcho` value MAC
key, `alias/cdkd-noecho-mac`, the first time it needs one in an account and
region: when it creates or updates a resource that reads a `NoEcho` parameter
([Comparing a value AWS does not report](state-management-secrets.md#how-a-deploy-compares-a-masked-value)).
An app with no `NoEcho` parameter never creates one, so it costs nothing.

| Key property | Value |
| --- | --- |
| Spec | `HMAC_256`, tagged `cdkd:purpose=noecho-value-mac` |
| Key policy | The account's IAM policies may grant `kms:GenerateMac` and administration; no `kms:VerifyMac`, no grants |
| Permissions to create it | `kms:DescribeKey`, `kms:CreateKey`, `kms:PutKeyPolicy`, `kms:CreateAlias` (`kms:UpdateAlias` to replace a key pending deletion) |
| Without them, or against an AWS Emulator | The deploy logs one line and re-sends such values |

A deploy that publishes assets to a region's cdkd asset storage also checks
that region for a key no stack of the state bucket uses:

| Region state | What the deploy does |
| --- | --- |
| Unused key | Ends by naming it with the command below. The full check runs at most once a day, cached under `~/.cache/cdkd` (or `$XDG_CACHE_HOME/cdkd`). A deploy that prints the notice first confirms the key still exists, so deleting it stops the notice at once |
| No key, or a key a stack uses | Records `noEchoMacKeyChecked` on the region's bootstrap marker. Later deploys make no call for the check |
| No bootstrap marker | Checks nothing |

When the region already has the key, `cdkd bootstrap` reports whether any
stack of the state bucket uses it. When none does, it prints the command that
retires it. `cdkd destroy` prints the same when it destroys the last stack of
the state bucket that used the key:

```bash
aws kms schedule-key-deletion --key-id <key ARN> --pending-window-in-days 7 --region <region>
```

Neither command deletes the key itself: stacks of other state buckets or
prefixes in the account may share it. A stack that still used a deleted key
re-sends the property once, and its next deploy creates a new key, pointing
the alias at it when the old key is still pending deletion.

Changed in v0.374.0: `cdkd bootstrap` no longer creates the key; earlier releases created it in every
region it bootstrapped.

## Re-running bootstrap

Running `cdkd bootstrap` again is safe. Without `--force`, it leaves existing
resources untouched and creates what is missing. That makes it the way to add
asset storage for a new region to an account that is already bootstrapped.

With `--force`, it reconfigures existing resources: it applies versioning, the
bucket policy, the lifecycle rule and ECR tag immutability again. It does not
change an existing bucket's default encryption; `--state-kms-key-id` (state
bucket) and `--bootstrap-kms-key-id` (asset bucket) do, with or without
`--force`.

### An existing state bucket

`--state-bucket` (and the default name) can name a bucket that already
exists. A plain re-run never changes it. `--force` replaces its bucket policy
and versioning, and `--state-kms-key-id` changes its default encryption, so
before either one cdkd checks that the bucket is a state bucket. It goes ahead
when any of these holds:

- the bucket has cdkd's default name (`cdkd-state-<account>`, or the older
  `cdkd-state-<account>-<region>`);
- it carries the tag `cdkd:state-bucket=true`, which cdkd puts on every state
  bucket it creates;
- every object and version in it is something cdkd wrote (the rule is in
  [Deleting the state bucket](cli-bootstrap-teardown.md#deleting-the-state-bucket)),
  which holds for a state bucket an earlier cdkd set up as long as nothing
  else was put in it, and for an empty one;
- or you pass `--adopt-existing-state-bucket`.

Otherwise it refuses with `STATE_BUCKET_NOT_OWNED` before changing anything,
and lists the objects. cdkd tags the state bucket after the change succeeds,
merging into its existing tags; without `s3:GetBucketTagging` /
`s3:PutBucketTagging` it warns and carries on. The check reads every version
(`s3:ListBucketVersions`).

cdkd adds the lifecycle rule to the state bucket's existing lifecycle
configuration. It keeps every rule already there, and it adds nothing when a
rule with its ID exists. A state bucket bootstrapped before the rule existed
gets it from the first deploy or destroy that runs a custom resource, at most
once per run. Adding the rule needs `s3:GetLifecycleConfiguration`,
`s3:PutLifecycleConfiguration` and `s3:ListBucket` on the state bucket.
Without them, cdkd prints a warning, leaves the configuration unchanged, and
carries on.

Do not use `--state-prefix custom-resource-responses`. The rule would expire
the state of a stack whose name starts with `cdkd-1` under that prefix. cdkd
does not add the rule while such a state exists, and it warns instead. It
checks only when it adds the rule, so a stack created after that is not
checked.

An account that was bootstrapped by an older cdkd needs no manual step. The
first deploy into each region creates the storage. Upgrading or downgrading
the binary is safe in either mode, because older binaries ignore the marker,
and both storages hold the same content-addressed objects.

## Teardown (`cdkd bootstrap --destroy`)

`cdkd bootstrap --destroy` removes one region's asset storage: the asset
bucket, the ECR repository and the marker. It asks for confirmation first, and
it refuses while a deployed stack still uses the storage.

```bash
cdkd bootstrap --destroy --region us-west-2          # asks for confirmation
cdkd bootstrap --destroy --region us-west-2 --yes    # no prompt (CI)
```

[Tearing down asset storage](cli-bootstrap-teardown.md) describes the steps,
the checks, and how to delete the state bucket as well.

## Relationship with `cdk bootstrap`

cdkd does not need `cdk bootstrap`. It deploys with the caller's credentials
and does not use CDK's bootstrap roles. It also does not resolve the
template's `BootstrapVersion` parameter. A region that `cdk bootstrap` never
touched therefore works.

One exception: for a cross-account reference that CDK generates for you, cdkd
reads the producer's outputs through the producer account's CDK lookup role,
so both accounts need `cdk bootstrap`, the producer's with
`--trust-for-lookup <consumer-account>`.
[Reading from another account](cross-stack-references.md#reading-from-another-account)
has the details.

After `cdkd export` hands a stack back to CloudFormation, `cdk bootstrap` is
the CDK CLI's own prerequisite again.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The requested storage exists (create), or is gone (teardown). Includes the cases where there was nothing to do. |
| `1` | Hard error: a refusal below, or an auth or AWS failure. |

| Refusal | When |
| --- | --- |
| `ASSET_STORAGE_NAME_CONFLICT` | Re-bootstrapping a region with `--asset-bucket` / `--container-repo` names that differ from the ones its marker records. |
| `ASSET_STORAGE_FOREIGN_REGION_BUCKET` | The named asset bucket is owned by this account but is in another region. |
| `ASSET_STORAGE_FOREIGN_BUCKET` | The named asset bucket is owned by another account, or access to it is denied. |
| `ASSET_STORAGE_NOT_OWNED` | An existing bucket / repository cdkd cannot prove it owns, without `--adopt-existing-asset-storage`; storage whose marker records the ownership tag but that no longer carries it; or a marker naming the state bucket or storage a CloudFormation stack owns. See [Existing storage and ownership](#existing-storage-and-ownership). |
| `ASSET_STORAGE_CDK_BOOTSTRAP_NAME` | A new `--asset-bucket` / `--container-repo` (one the region's marker does not name) has the shape of AWS CDK bootstrap storage. |
| `ASSET_STORAGE_OWNERSHIP_UNREAD` | Bootstrap, teardown or `cdkd gc` cannot finish an ownership read it needs: the recorded ownership tag (`s3:GetBucketTagging` / `ecr:DescribeRepositories` / `ecr:ListTagsForResource` denied, or no repository ARN), or the CloudFormation owner of a CDK-shaped name the marker records (`cloudformation:DescribeStackResources` / `s3:GetBucketTagging` denied). |
| `INVALID_ASSET_STORAGE_NAME` | An `--asset-bucket` / `--container-repo` name fails the validation rules. |
| `INVALID_OPTIONS` | Contradictory flags: `--asset-bucket` / `--container-repo` / `--adopt-existing-asset-storage` / `--bootstrap-kms-key-id` with `--destroy` or `--no-assets`, `--adopt-existing-state-bucket` with `--destroy`, an `--asset-bucket` that is the state bucket, `--state-kms-key-id` with `--destroy`, or `--include-state-bucket` without `--destroy`. A `--state-kms-key-id` / `--bootstrap-kms-key-id` key that is empty, missing, unreadable, in another region, AWS managed (including `AWS_MANAGED_KEY`), disabled or not a symmetric encryption key. `--bootstrap-kms-key-id` when the asset bucket is also the state bucket. |
| `STATE_BUCKET_ENCRYPTION_UNREAD` / `ASSET_BUCKET_ENCRYPTION_UNREAD` | `--state-kms-key-id` / `--bootstrap-kms-key-id` on a bucket whose current default encryption cannot be read. |
| `ASSET_STORAGE_LOCKED` | Teardown: a stack in the state bucket holds a lock. Wait for it, clear a stale one with [`cdkd force-unlock`](cli-force-unlock.md), or pass `--force`. |
| `ASSET_STORAGE_IN_USE` | Teardown: a deployed stack's state, or a pending rollback journal, still references the region's asset storage, or a deploy or rollback ran during the scan. `--force` overrides. |
| `STATE_BUCKET_MARKER_SCAN_FAILED` | `--destroy --include-state-bucket` could not list the state bucket, so other markers cannot be checked. |
| `STATE_BUCKET_NOT_EMPTY` | `--include-state-bucket` with stack state still in the bucket. |
| `STATE_BUCKET_HOLDS_FOREIGN_OBJECTS` | `--include-state-bucket` when the state bucket holds an object, or an earlier version of one, that cdkd did not write, without `--include-foreign-objects`. See [Deleting the state bucket](cli-bootstrap-teardown.md#deleting-the-state-bucket). |
| `STATE_BUCKET_NOT_OWNED` | `--force` / `--state-kms-key-id` on an existing state bucket that holds objects cdkd did not write, without `--adopt-existing-state-bucket`. See [An existing state bucket](#an-existing-state-bucket). |
| `STATE_BUCKET_HOLDS_MARKERS` / `STATE_BUCKET_HOLDS_SIBLING_MARKERS` | `--include-state-bucket` while another region, or another spelling of this one, still has a marker. |
| `NON_INTERACTIVE_CONFIRM` | The teardown confirmation was reached without a terminal. Pass `-y` / `--yes`. |

[Exit codes](cli-reference-exit-codes.md) has the table for every command.

## Related

- [Getting Started](getting-started.md): where bootstrap fits in a first run
- [Tearing down asset storage](cli-bootstrap-teardown.md): `--destroy` in full
- [`cdkd gc`](cli-gc.md): collecting the storage this command creates
- [`cdkd publish-assets`](cli-publish-assets.md): publishing assets without deploying
- [State Store](state-management.md): what the state bucket holds
