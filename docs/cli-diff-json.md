---
title: "cdkd diff: JSON output"
description: "The shape of cdkd diff --json: one record per stack, its changes, output changes, destructive changes and nested stacks."
---

# cdkd diff: JSON output

`cdkd diff --json` prints the diff as JSON for a script or a CI job to read.
The output is an array with one record per stack: the ones you name and the
stacks they depend on, without those
[CloudFormation manages](mixed-estates.md#both-stacks-in-one-cdk-app), each
before the stacks that need it. Pick a record by its `stack`, not by its
position, or pass `-e` to leave the dependencies out. Progress messages are
suppressed, so stdout holds only the JSON.

```bash
cdkd diff MyStack --json

# stacks with changes
cdkd diff --all --json | jq '.[] | select(.changes != []) | .stack'
```

## The record for one stack

```json
[
  {
    "stack": "MyStack",
    "region": "us-east-1",
    "changes": [
      {
        "logicalId": "ApiFunction",
        "changeType": "UPDATE",
        "resourceType": "AWS::Lambda::Function",
        "propertyChanges": [
          {
            "path": "Timeout",
            "oldValue": 3,
            "newValue": 30,
            "requiresReplacement": false
          }
        ]
      }
    ],
    "outputChanges": [],
    "adoptedOrphans": [],
    "blocking": [],
    "unreadable": [],
    "unreadableContainers": [],
    "unreadableOrphans": [],
    "destructiveChanges": [],
    "children": []
  }
]
```

Every field at the top level of a record is always present, so a script can
rely on the same set of keys in every run. The exceptions are
`keptOldCopies`, `ownNameHolders` and `undecidedOutputs`, present only on a
record that has one.

| Field | Holds |
| --- | --- |
| `changes` | One entry per changed resource. |
| `outputChanges` | One entry per changed stack output. |
| `adoptedOrphans` | Logical IDs the deploy would [adopt from a rollback orphan](cli-diff.md#adopted-from-a-rollback-orphan). |
| `blocking` | Why the deploy would refuse this stack, one message each; any entry makes the diff [exit `3`](cli-diff.md#exit-3-the-deploy-would-refuse). |
| `destructiveChanges` | All destructive changes, including those allowed by `--allow-change`. |
| `keptOldCopies` | Present when the deploy keeps an old copy an earlier deploy replaced, because a stack outside the selection still uses it: `logicalId`, `resourceType`, `constructPath` when recorded, and `heldBy`, the stacks that still use it. |
| `ownNameHolders` | Present when a replacement re-creates an old copy an earlier deploy replaced and still keeps, under its name: one warning per replacement, as the text output prints it, for [the types that get one](cli-diff.md#an-old-resource-an-earlier-deploy-replaced). |
| `undecidedOutputs` | Names of outputs the deploy may add, change or remove, because [they depend on a value the diff does not know](cli-diff.md#conditions-the-diff-cannot-decide). |
| `children` | One record per nested stack. |
| `unreadable` | Resources in state the diff could not read. |
| `unreadableContainers` | Whole parts of state the diff could not read. |
| `unreadableOrphans` | Rollback leftovers in state the diff could not read. |

The sections below describe each one.

## `changes`

`changes` has one entry for each resource the deploy would create, update or
delete. Resources that would not change are left out.

Every entry has `logicalId`, `changeType` and `resourceType`. The fields
below appear only when they apply:

| Field | Present when |
| --- | --- |
| `propertyChanges` | At least one property changes. |
| `attributeChanges` | At least one attribute changes. |
| `nestedChildHeal` | `true` on a nested stack the deploy updates only so that its own deploy fixes a record below it: an SSM parameter name an older cdkd recorded with a leading `/`, or the text of a `{{resolve:...}}` reference an earlier cdkd sent instead of its value. |
| `nestedChildUnfinished` | `true` on a nested stack the deploy updates again because an earlier deploy failed or stopped partway through its update, or because its own record changed since (`cdkd state orphan --resource`, `cdkd drift --revert`, or a value AWS did not take). |
| `nestedChildSsmKey` | `true` on a nested stack the deploy updates only because its `Parameters` pass a key to an `AWS::SSM::Parameter::Value<...>` parameter of a nested stack, which the deploy reads from Parameter Store again, as CloudFormation does on every stack update. |
| `nestedChildOutsideRead` | `true` on a nested stack the deploy updates only because a value its template, or one below it, reads from outside the stack (Parameter Store, or another stack's export or output) changed, or can no longer be read. |
| `nestedChildMaskedRead` | `true` on a nested stack the deploy updates only because a planned resource, or an output of the nested stack that holds it, reads one of its outputs that state holds as `***`: the run gives the value again. |
| `nestedStackTagsChanged` | `true` on a nested stack the deploy updates because its [stack tags](cli-deploy.md#stack-tags) changed, so its resources get the new tags. |
| `providerReplacement` | An `UPDATE` the deploy carries out by replacing the resource although no property row says so; the value says why. With `updateUnsupported: may`, the deploy may not replace it. |
| `updateUnsupported` | `providerReplacement` is present because AWS cannot update the type in place: `will`, or `may` when only the deploy can tell whether anything changes. |
| `prefixRename` | An `UPDATE` that renames an IAM role or managed policy because the run's [stack-name prefix setting](cli-deploy-tuning-name-migration.md) derives its declared name in the other form: `drops-prefix` or `adds-prefix`. The deploy replaces it, creating the new one first. |
| `ccApi` | The resource would go through the Cloud Control API. |
| `movedTo` | A `DELETE` that [`cdkd refactor`](cli-refactor.md) would keep: `{ "stackName", "logicalId" }` of where the resource reappears. |

`ccApi` is a list of strings. It is the JSON form of the `[via CC API: ...]`
note in the [text output](cli-diff.md#via-cc-api-routing).

### `propertyChanges`

Each entry gives the property's `path`, its `oldValue` and `newValue`, and
`requiresReplacement`. An entry flagged `newValueKnownAfterDeploy` also carries
`newValueTemplate`.

The notes that the text output prints in square brackets appear here as
flags. A flag is present and `true` on the lines that carry the note, and
absent on all others.

| Flag | Note in the text output |
| --- | --- |
| `replacementPropagated` | `[replacement propagated]` |
| `inPlacePropagated` | `[attribute propagated]` |
| `readProvenancePromoted` (with `inPlacePropagated`) | `[read value moved upstream]` |
| `maskedExpressionChanged` | `[masked input or expression changed]` |
| `newValueKnownAfterDeploy` | `[reads a resource this deploy changes]` |

Three things to know when reading these entries:

- On an entry with `maskedExpressionChanged`, `oldValue` and `newValue` are
  both `***`.
- On an entry with `newValueKnownAfterDeploy`, `newValue` was resolved
  against the resources as they are now. It still embeds the old physical ID,
  ARN or attribute of the resource this deploy changes, so it is not the value
  the deploy will write. `newValueTemplate` holds the template value the text
  output prints instead.
- On a propagated entry, `requiresReplacement: true` means the resource may be
  replaced. It is not a verdict, because the deploy decides once it knows the
  new value.

## `outputChanges`

Each entry describes one changed stack output:

```json
{
  "name": "BucketArn",
  "changeType": "MODIFY",
  "oldValue": "arn:aws:s3:::old-bucket",
  "newValue": "arn:aws:s3:::my-bucket",
  "export": false
}
```

| Field | Holds |
| --- | --- |
| `name` | The output's name. |
| `changeType` | `ADD`, `MODIFY` or `REMOVE`. |
| `oldValue` | The value in state. Absent on an `ADD`. |
| `newValue` | The value the deploy would publish. Absent on a `REMOVE`, and when `newValueKnownAfterDeploy` is `true`. |
| `newValueKnownAfterDeploy` | `true` when the output reads something this deploy changes, so only the deploy knows the value. Absent otherwise. |
| `export` | Whether the row is an export name. |
| `oldValueRedacted` | `true` when the old value is withheld, as it is for an output the diff cannot resolve before the deploy. |
| `nameRedacted` | `true` when the name is masked or withheld. |

cdkd withholds an old value, or masks a name, when it may hold a secret. In
that case `oldValue` is replaced by `oldValueRedacted: true`. A name that
holds a secret is masked or withheld and carries `nameRedacted: true`, and two
withheld rows can then have the same `name`. The reasons are under
[cdkd diff: secrets and NoEcho values](cli-diff-secrets.md).

## `destructiveChanges`

Each entry describes one destructive change. It has
`logicalId`, `resourceType`, `impact`, `constructPath` when state records
one, `movedTo` on a `WILL_DESTROY` removal [`cdkd refactor`](cli-refactor.md)
would keep, `earlyDelete` on a `WILL_REPLACE` whose old resource is deleted
before the deploy succeeds, and `oldCopy: true` on a `WILL_DESTROY` that is no
template change but the old resource an earlier deploy replaced and kept in
state, which the deploy deletes (its `logicalId` is the replaced resource's).

| `earlyDelete` | The old resource is deleted |
| --- | --- |
| `before-create` | Before its replacement is created (an SNS subscription its provider re-creates) |
| `during-deploy` | Before the deploy succeeds (a renamed Route 53 record set, in the batch that creates the new one) |
| `recreate` | Before its replacement is created, unless the replacement takes another name (a `--recreate-via-*` target; the deploy's approval prompt only) |
| `on-collision` | Before its replacement is created, only when AWS refuses a second copy beside it (a type CloudFormation replaces delete-first) |
| `may-before-create` / `may-during-deploy` | As above, unless a value marked "may require replacement" moves, when the deploy creates the replacement first |

A failed deploy's rollback re-creates such a resource from its recorded
properties only. Under `UpdateReplacePolicy: Retain` a renamed Route 53 record
set keeps the old record instead; `earlyDelete` is set all the same. See
[`--fail-on`](cli-diff.md#destructive).

| `impact` | Text output |
| --- | --- |
| `WILL_REPLACE` | `will be replaced` |
| `MAY_REPLACE` | `may be replaced` |
| `WILL_DESTROY` | `will be destroyed` |
| `WILL_ORPHAN` | `will be orphaned` |
| `MAY_DESTROY` | `may be destroyed` |
| `MAY_ORPHAN` | `may be orphaned` |

A `MAY_DESTROY` or `MAY_ORPHAN` row can have no entry in `changes`: the resource
changes only if its condition turns out false.

What each impact means is under
[`--fail-on`](cli-diff.md#destructive).

## `children`

`children` holds one record per nested stack, in the same shape as the record
for a top-level stack. It is filled only with `--recursive`,
`--fail-on=destructive` or `--fail-on=broadening`, and is empty otherwise.

## The three `unreadable` fields

These fields are empty unless the state record is damaged. When any of them
holds an entry, `changes` does not show everything, because the diff treated
the damaged part of state as empty.

| Field | Holds |
| --- | --- |
| `unreadable` | The logical ID of each resource entry the diff dropped. |
| `unreadableContainers` | `"resources"` or `"orphans"`. |
| `unreadableOrphans` | One element per unreadable rollback leftover. |

`unreadableContainers` lists `"resources"` when the whole map of resources is
not an object, and `"orphans"` when the list of rollback leftovers is not a
list. Each element of `unreadableOrphans` is the leftover's `logicalId`, or
`null` when the record has none.

A rollback leftover is a resource a failed deploy left in AWS, which state
remembers so that the next deploy can adopt it. What the diff does with each
kind of damage is under
[cdkd diff: incomplete or malformed state](cli-diff-state-records.md#when-the-state-record-is-malformed).

## Control characters in the payload

Control, format and line-separator characters in the payload are written as
`\uXXXX` escapes. A JSON parser turns them back into the same values, and
printing the raw payload cannot run a terminal control sequence.

## Related

- [`cdkd diff`](cli-diff.md): the text output, the exit codes and the options
- [cdkd diff: stack outputs](cli-diff-outputs.md): what an output change is
- [cdkd diff: incomplete or malformed state](cli-diff-state-records.md): the `unreadable` fields in context
