---
title: Tearing down asset storage
description: "What cdkd bootstrap --destroy deletes, the checks it runs first, how it finds a region's marker, and when --include-state-bucket is refused."
---

# Tearing down asset storage

`cdkd bootstrap --destroy` removes one region's cdkd-owned asset storage: the
asset bucket, the container-asset ECR repository, and the bootstrap marker
that records their names. It is the cdkd equivalent of deleting the CDK CLI's
`CDKToolkit` stack. The state bucket is kept unless you ask for it to be
deleted too.

```bash
cdkd bootstrap --destroy --region us-west-2          # asks for confirmation
cdkd bootstrap --destroy --region us-west-2 --yes    # no prompt (CI)
cdkd bootstrap --destroy --region us-west-2 --include-state-bucket
```

The flags are listed under [`cdkd bootstrap`](cli-bootstrap.md#options).

## What the teardown does, in order

1. It reads the asset bucket and repository names from the region's marker, so
   custom names work. It then checks that cdkd owns that storage, and refuses
   with `ASSET_STORAGE_NOT_OWNED` / `ASSET_STORAGE_OWNERSHIP_UNREAD` otherwise;
   `--force` does not override this. See
   [Existing storage and ownership](cli-bootstrap.md#existing-storage-and-ownership).
2. It refuses with `ASSET_STORAGE_LOCKED` while any stack holds a lock, and
   with `ASSET_STORAGE_IN_USE` while the state of any deployed stack, or a
   pending rollback journal, still references the bucket or repository, or when
   a deploy or rollback ran while it read them. A state file or journal it
   cannot parse counts as a reference. `--force` overrides these checks.
3. It prints the deletion plan and asks for confirmation (`y/N`, default no).
4. It marks the region's deletion window `running` in the state bucket, the
   same marker [`cdkd gc`](cli-gc.md#deploys-that-use-the-storage) writes, and
   refuses with `GC_CONCURRENT_RUN` while another run holds it. It then lists
   the state bucket again: a deploy or rollback that started or finished while
   the prompt waited refuses the run (`GC_LOCKED` or `GC_STATE_CHANGED`).
   `--force` skips this comparison, as it skips step 2.
5. It empties and deletes the asset bucket, including all versions and delete
   markers.
6. It force-deletes the ECR repository.
7. It deletes the marker last, so a crash partway through leaves the region
   opted in, and then marks the deletion window `done`.

> [!NOTE]
> The next `cdkd deploy` into the region creates the storage again, unless you
> opt out with `--no-auto-asset-storage` or
> `context.cdkd.autoAssetStorage: false`.

## The in-use check

Step 2 protects stacks that still depend on the storage. It covers every state
file in the state bucket, whatever `--state-prefix` each stack was deployed
under.

If you override the check with `--force`, Lambda functions that are already
running keep working after the storage is deleted. A later deploy or rollback
of those stacks would break, because the assets they reference are gone.

A deploy that uses the storage reads the deletion window after taking its
stack lock. It waits while the teardown runs, then checks its assets again and
refuses before provisioning when one is gone.

## Edge cases

- **No terminal.** Without `--yes`, cdkd refuses a run that has no terminal to
  confirm on.
- **Pieces that are already missing.** cdkd skips each with an info line. A
  region that has no marker is a no-op.
- **A bucket another account holds under the same name.** Every S3 call
  passes `ExpectedBucketOwner`, so cdkd refuses that bucket and does not
  delete it.
- **An interrupted teardown.** Deploys into the region then fail with a hint
  to bootstrap again. They do not fall back to legacy mode.

## Finding the marker for a region

cdkd lower-cases the region before the region reaches an AWS client or the
marker key. It looks for the marker under the lower-case key first, and under
the spelling you passed second, as [`cdkd gc`](cli-gc.md) does. The marker it
deletes is the one it read the names from.

### A region bootstrapped under two spellings

A region that was bootstrapped under more than one spelling of its name, such
as `us-west-2` and `US-WEST-2`, has more than one marker. The teardown then:

- deletes one marker and the storage that marker names;
- warns about each remaining marker, naming its key and the `--region`
  spelling that reaches it;
- leaves in place the storage that the remaining markers name, because each
  marker is the only record of its names.

cdkd runs the same search when it finds no marker under either spelling, so a
marker under a third spelling is reported. In that case cdkd does not suggest
running `cdkd bootstrap` again, because that would write a second marker with
the default names.

The search lists the state bucket, which needs `s3:ListBucket`. Without that
permission, a plain `--destroy` proceeds and warns that it could not search.

## Deleting the state bucket

The teardown keeps the state bucket by default. `--include-state-bucket`
deletes it too. cdkd refuses the flag while the bucket still holds something
that another stack or region needs:

| The bucket still holds | Refusal | What to do |
| --- | --- | --- |
| Any stack's state, under any `--state-prefix` | `STATE_BUCKET_NOT_EMPTY` | Destroy every stack first. `--force` does not override this. |
| Another region's marker | `STATE_BUCKET_HOLDS_MARKERS` | Tear those regions down first. |
| A marker for this region under another spelling | `STATE_BUCKET_HOLDS_SIBLING_MARKERS` | Tear it down with the spelling the refusal names. |
| Markers cdkd cannot list | `STATE_BUCKET_MARKER_SCAN_FAILED` | Grant `s3:ListBucket` on the state bucket. |
| An object, or an earlier version of one, that cdkd did not write | `STATE_BUCKET_HOLDS_FOREIGN_OBJECTS` | Move or delete those objects, keep the bucket by leaving out `--include-state-bucket`, or pass `--include-foreign-objects` to delete them too. |

The second row exists because deleting another region's marker along with the
bucket would switch that region back to legacy mode without notice.

The last row exists because the teardown deletes every object and every
version in the bucket. Before the prompt, cdkd lists every version
(`s3:ListBucketVersions`) and checks that each one is something cdkd wrote:

- it has the exact shape of a key cdkd writes: a stack's
  `<prefix>/<stack>/<region>/state.json`, `lock.json`, rollback journal,
  sidecars and `deployments/` history, a prefix's `_index/` and `_refactor/`
  files, or a marker cdkd keeps at the bucket root (`cdkd-bootstrap/<region>.json`,
  `_cdkd-registry/`, `_cdkd-gc/`, a custom-resource response, a wait condition
  signal, a `cdkd-migrate-tmp/` template). Any `--state-prefix` counts, an
  empty or trailing-slash one included;
- or it lies under `<prefix>/<stack>/` for a stack one of those keys proves,
  which covers layouts earlier releases wrote for that stack. The older
  region-less `<prefix>/<stack>/state.json` and `lock.json` count under `cdkd`,
  a prefix another key proves, or the one you pass with `--state-prefix` (pass
  it when a custom prefix holds only that older layout).

Delete markers hold no data and are not counted. A key that only sits next to
cdkd's, such as `<prefix>/report.csv`, is not cdkd's. The refusal shows the
number of versions and objects, a count per top-level prefix, the first keys,
and the `aws s3api list-object-versions` commands that list all of them, so you
can see everything before you decide. When some of them have the older
region-less layout, it also names each prefix they sit under with the
`--state-prefix` that would prove them; pass it if that is your prefix, rather
than `--include-foreign-objects`, which would delete them. Move or delete them, or pass
`--include-foreign-objects` to delete them with the bucket. `--force` does not
override the check, and the `cdkd:state-bucket` tag does not either. While
emptying the bucket, cdkd checks each listed page again against what the first
listing proved, and stops before deleting a page that holds anything else.

## Related

- [`cdkd bootstrap`](cli-bootstrap.md): creating the storage, and the refusal codes
- [`cdkd gc`](cli-gc.md): deleting unreferenced assets and keeping the storage
- [Region resolution](cli-reference-region.md): which region a bare `--destroy` acts on
- [State Store](state-management.md): what the state bucket holds
