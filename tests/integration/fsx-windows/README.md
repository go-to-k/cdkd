# fsx-windows

Integration test for the `AWS::FSx::FileSystem` **Windows** (FSx for
Windows File Server) variant of the SDK provider (issue #1088, follow-up
to PR #1085). PR #1085 shipped the Windows / ONTAP / OpenZFS variants but
live-integ-verified only OpenZFS `SINGLE_AZ_1`; this fixture closes the
Windows half of that gap (the ONTAP half is `fsx-ontap`).

The fixture uses the L1 `fsx.CfnFileSystem` and checks the recorded SDK
route for each file system.

## Why the directory is created outside cdkd

A Windows file system must join an Active Directory at creation. The
fixture uses one AWS Managed Microsoft AD for all three joins. Managing
the directory separately lets the script wait for the directory to be
active, retrieve its DNS addresses and wait for its ENIs at teardown.

`verify.sh` creates the directory out of band with
`aws ds create-microsoft-ad`, inside the VPC that the cdkd stack deploys,
and feeds its id back to the stack through the `FSX_AD_ID` env var:

- `FSX_AD_ID` unset → VPC, dedicated KMS key, join secret and resource
  policy, and a CloudWatch Logs group under `/aws/fsx/`.
- `FSX_AD_ID` set → also create three Windows file systems. One uses
  `ActiveDirectoryId`. The other two use the directory's DNS addresses,
  domain, OU and delegated FSx administrators group through
  `SelfManagedActiveDirectoryConfiguration`.

Phase 5 unsets the same variable so the file systems leave the domain
before the directory is deleted.

## Resources

- `AWS::FSx::FileSystem` — three single-AZ file systems provisioned in parallel.
- `AWS::EC2::VPC` — 2 AZs, public subnets only, no NAT. Two AZs are
  required because `DirectoryVpcSettings.SubnetIds` needs exactly two
  subnets in **different** Availability Zones. All three file systems
  use the first subnet and the VPC's default security group.

## Cost bounding

| Value | Choice | Reason |
| --- | --- | --- |
| `DeploymentType` | `SINGLE_AZ_1` and `SINGLE_AZ_2` | The directory-ID case keeps the original single-AZ type. Both self-managed joins use the second generation. |
| `StorageType` / `StorageCapacity` | `SSD` / `32` GiB | SSD's minimum is 32 GiB; HDD's is 2000 GiB, so SSD is both the floor and cheaper at this size (FSx for Windows quotas: "Minimum storage capacity, SSD file systems: 32 GiB"). |
| `ThroughputCapacity` | 8, 16 and 32 MBps | The directory-ID, password and audited secret joins use these tiers respectively. |
| `AutomaticBackupRetentionDays` | `0` | Disables automatic backups (default is 30), so the run cannot leave chargeable backups behind. |
| Managed AD `Edition` | `Standard` | The cheaper of `Standard` / `Enterprise`. The `CreateMicrosoftAD` default is `Enterprise`, so it must be passed explicitly. |
| Managed AD `Name` | `corp<first UUID segment>.<last UUID segment>.cdkd-integ.com` | The first label fits the NetBIOS short name. The domain and all FSx aliases vary by run. |
| Managed AD `Password` | random per run | The join secret generates it once. The directory request uses a private file. The password join uses a dynamic reference and the secret join uses its ARN. |
| UPDATE property | `WeeklyMaintenanceStartTime` | A metadata-only mutable `WindowsConfiguration` sub-property. A `ThroughputCapacity` change exercises the same `applyWindowsUpdateField` mapping but swaps the underlying file servers and adds ~30 minutes of billed wall clock. |

## Phases (verify.sh)

1. **Deploy** with `FSX_AD_ID` unset to create the VPC and join and audit resources.
2. **Create the Managed Microsoft AD** out of band and wait for stage
   `Active`.
3. **Deploy** with `FSX_AD_ID` set. Check the three file systems' SDK routes,
   both DNS addresses, join credentials and audit destination, and verify
   the password is absent from persisted state. On the directory-ID file
   system, assert `AVAILABLE`, `SINGLE_AZ_1` / `SSD` / 32 GiB / 8 MBps /
   automatic backups disabled / maintenance `1:05:00`, that no backup
   exists for the file system, that
   `WindowsConfiguration.ActiveDirectoryId` is the directory from phase
   2, that the `DNSName` / `ResourceARN` `Fn::GetAtt` outputs match AWS
   (and that `DNSName` sits under the fixture domain, which witnesses the
   domain join), and that state routes the resource via the SDK provider
   (`provisionedBy=sdk`).
4. **Update** (`CDKD_TEST_UPDATE=true`): `WeeklyMaintenanceStartTime`
   `1:05:00 -> 2:06:00` (`UpdateFileSystem` — a mutable
   `WindowsConfiguration` sub-property), tag value change AND tag removal
   (`TagResource` / `UntagResource`), and an `Aliases` swap — one dropped,
   one added, the kept one re-cased (`DisassociateFileSystemAliases` /
   `AssociateFileSystemAliases`, go-to-k/cdkd#5469). Asserts the
   FileSystemId is unchanged (in-place, no replacement), the AD binding is
   untouched, and the aliases read back as declared (lowercased, any order).
   Then remove only `AuditLogConfiguration`, check that both levels are
   `DISABLED` and the destination is absent. Declare both disabled levels
   explicitly to exercise a repeated reset, then restore logging. Drop
   `DnsIps` from the password join, then `DomainJoinServiceAccountSecret`
   from the secret join. Each removal also changes that file system's
   maintenance window from `1:05:00` to `2:06:00` to prove the update
   reached AWS. Both omitted AD values must survive in AWS and disappear
   from the declared properties in state. Check all three original IDs
   after every update.
5. **Delete the file systems through cdkd** by re-deploying with
   `FSX_AD_ID` unset. Verify deletion by ID and tag, and sweep final
   backups for each ID.
6. **Delete the Managed AD.** This phase asserts that the deletion was
   **accepted and is progressing** — *not* that the directory record has
   vanished. See "Why Phase 6 does not wait for the record to disappear"
   below. It then waits for the directory's **ENIs** to be released, which
   is the real precondition for Phase 7.
7. **Destroy** the stack. Verify the VPC, secret and log group are gone,
   the key is pending deletion, and no stack state versions remain.

The cleanup trap runs on failure, `INT` and `TERM`. It removes file
systems and final backups before deleting the directory and stack.

### Asserting "backups are disabled"

AWS **omits** `AutomaticBackupRetentionDays` from `DescribeFileSystems`
when automatic backups are disabled rather than echoing `0`, and the AWS
CLI renders the absent field as `None`. This was observed live on the
**ONTAP** variant (2026-07-20); the Windows variant has not been observed
live, so `verify.sh` does not assume symmetry — it accepts absent-or-`0`,
which is correct whichever way the Windows API serializes it. What *was*
verified for Windows specifically: the field is optional in
`WindowsFileSystemConfiguration` (so omission is representable) and the
create-time default is **30**, so a template that failed to carry the
property would report `30`, which is still rejected. The retention field
is only a proxy anyway — the assertion that actually protects the bill is
the `describe-backups` check keyed on `FileSystem.FileSystemId`.

### Final backups

`AutomaticBackupRetentionDays: 0` only disables **scheduled** backups.
cdkd's delete sends a bare `DeleteFileSystem` with no `SkipFinalBackup`
(deliberate CloudFormation parity — CFn exposes no such property), and
the Windows API default is to take a **final backup** that outlives the
file system and bills per GB-month. `verify.sh` therefore sweeps and
asserts on backups explicitly after the delete; the file-system
assertions alone would not catch this.

### Why Phase 6 does not wait for the record to disappear

Managed AD teardown **outlives this fixture**. Two ~96-minute live runs
(2026-07-19/20) each spent a full 2400s waiting for the deleted directory
to stop being returned, and it vanished only some time after the script
had already exited. Blocking on that adds ~40 minutes to every run for no
safety gain: a directory in `Deleting` completes on its own, nothing the
fixture does can speed it, and the delete cannot be cancelled.

So Phase 6's verdict is deliberately scoped to **"the deletion was
accepted and is progressing"**:

| Observed state | Verdict |
| --- | --- |
| `Stage=Deleted`, or `EntityDoesNotExist` | pass |
| `Stage=Deleting` at the deadline | pass, with a loud `WARNING` |
| `Stage=Failed` | **fail** |
| any other stage, or an undetermined API error | **fail** |

The invariant that actually matters — *nothing chargeable remains* — is
still enforced, by the file-system, backup and directory sweeps. A
genuinely stuck or failed deletion still fails the run.

**`Stage=Deleted` is documented but was never observed on this path.** The
Directory Service admin guide defines it ("The directory has been deleted.
All resources for the directory have been released"), so the branch is
legitimate — but across two runs the record went from `Deleting` straight
to absent. Treat that branch as belt-and-braces, not as the expected path.

### Read-after-write: the first probe reports the PRE-delete stage

`DeleteDirectory` returns before the stage flips, so the first
`DescribeDirectories` after it still reports `Active`. Failing on that
stale read is what broke run #4 — and it is the same class the EMR
providers hit, where `waitForGroupReady` read the pre-`Modify` state on
poll #1.

The wait mirrors that fix (`hasLeftInitialState` in
`src/provisioning/providers/emr-instance-group-config-provider.ts`): it
remembers the stage seen first and does not apply the "unexpected stage"
verdict until the directory is observed **leaving** it.

Crucially this does **not** swallow a genuine failure — exactly as in the
provider, a directory that never leaves its initial stage falls through to
the deadline and **fails**, because that is an un-accepted delete. The
tolerance only suppresses the verdict while the read is still plausibly
stale. An API error is never counted as a transition either.

Because the wait returns as soon as `Deleting` is observed, the budget is
spent only in the broken case — so it can be generous without costing
wall clock on the happy path.

### The ENI gate is the one wait that is load-bearing

Phase 7 runs `cdkd destroy`, which deletes the VPC — and its subnets
cannot be deleted while the Managed AD still holds ENIs in them. AWS
releases those only at `Stage=Deleted` ("All resources for the directory
have been released"). So tolerating a still-`Deleting` record in the
*verdict* is safe, but proceeding to Phase 7 with its ENIs still attached
is not: the destroy would fail with `DependencyViolation`.

Phase 6 therefore waits on the **ENIs** rather than on the record — the
precise precondition, and potentially satisfied earlier. That wait gets
the real budget (`DIR_ENI_WAIT_SECONDS`, 2400s) and **fails** on timeout,
because it is a genuine blocker rather than a bookkeeping detail.

The ENI query matches the directory id inside the interface `Description`.
If AWS ever changes that wording the query returns empty and the gate
passes immediately — it fails **open**, leaving Phase 7 to surface any
real problem rather than blocking the run on a string match.

### "Deleted" is not spelled the same way by both services

The two services signal deletion differently, and the probes in
`verify.sh` are deliberately **not** symmetric:

| | Terminal signal | Why |
| --- | --- | --- |
| FSx | `FileSystemNotFound` error | `FileSystemLifecycle` has no `DELETED` value (`AVAILABLE`/`CREATING`/`DELETING`/`FAILED`/`MISCONFIGURED`/`MISCONFIGURED_UNAVAILABLE`/`UPDATING`) — a deleted file system simply stops being returned. |
| Directory Service | `Stage == Deleted`, **or** `EntityDoesNotExist` | AWS keeps returning a deleted directory **successfully** for a while with `Stage=Deleted`. Waiting only for an API error spins until the deadline and then wrongly reports a leak. |

Both probes keep a distinct "indeterminate" result for any other API
error (a throttle or expired credential must never read as "gone"), and
both treat the service's `FAILED` / `Failed` state as a loud failure
rather than as deletion. The `Stage!='Deleted'` filter on the
directory-listing query exists for the same reason.

### Run isolation

`verify.sh` generates a fresh UUID for the stack, state prefix, VPC,
join secret, audit log group and `cdkd-integ` tag. Cleanup uses this
run's file system IDs and tags. Phase 3 uses `--no-rollback` so the
cleanup trap can identify the other file systems if one creation fails
and avoid leaving their final backups behind. It deletes the directory by its creation
ID or, if that response was lost, by matching both VPC ID and domain.
An interrupted first deploy can leave no outputs. The secret and log
group have run-specific names, and the KMS key can be found by its run
tag. There is no pre-run sweep.

### Not covered

Stated explicitly rather than left to inference:

- **Other Windows settings.** The fixture does not exercise
  `FsrmConfiguration` or change `DiskIopsConfiguration` in place.
- **The asynchronous admin-action wait**, because a metadata-only update
  reports no pending action. It stays live-covered by `fsx-openzfs`,
  whose UPDATE scales `ThroughputCapacity`.

## Timing

The Managed AD has taken 57 minutes to become active. The creation
timeout is 90 minutes. Allow ~10 minutes for deletion.
Windows file system creation has exceeded an hour. The fixture sets
a two-hour timeout for that step. Allow another 10 minutes for deletion,
plus the update phases.

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> ./verify.sh
```
