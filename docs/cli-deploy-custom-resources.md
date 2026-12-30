---
title: "cdkd deploy: custom resources"
description: "How cdkd deploy handles a custom resource whose ServiceToken changed, and what to do when it skipped a custom-resource delete."
---

# cdkd deploy: custom resources

A custom resource is a resource whose create, update and delete are carried
out by a handler you supply, usually a Lambda function. The resource's
`ServiceToken` property is the handler's ARN. This page covers the response
module cdkd adds to an inline handler, and the three situations where
`cdkd deploy` treats a custom resource differently from other resources: the
`ServiceToken` changed, an update answered a new physical id, or cdkd could not
send the delete.
Against an S3 emulator, see
[The custom-resource response endpoint](troubleshooting-internals.md#the-custom-resource-response-endpoint).

## Inline handlers and the cfn-response module

CloudFormation adds a helper module to an inline function (`Code.fromInline`,
`Code.ZipFile`) that loads it. cdkd does the same, in the same cases:

| Runtime | Inline code | Files added |
| --- | --- | --- |
| Node.js | `require('cfn-response')` or `require('./cfn-response')` | `cfn-response.js`, `node_modules/cfn-response.js` |
| Python | `import cfnresponse` | `cfnresponse.py` |

An ESM `import` of `cfn-response`, `from cfnresponse import send` and
`import json, cfnresponse` add nothing, on CloudFormation or on cdkd. Code
deployed from an asset never gets the module.

The module is cdkd's own, with the interface AWS documents: `SUCCESS`, `FAILED`
and `send(event, context, responseStatus, responseData, physicalResourceId,
noEcho)`, plus `reason` in Python. It differs from AWS's in these ways:

- It logs the response status and the HTTP status code, never the response
  body. AWS's logs the whole body, `Data` included.
- The Node.js `send` always returns a promise. On Node.js 24 and later, which
  have no `context.done`, return or await it.
- The Node.js `send` uses the scheme and port of the response URL, so it also
  works against an S3 emulator.
- `send` gives up on an address that is silent for 30 seconds. Python retries
  it, as it does a refused connection; Node.js does not retry.

A function that Cloud Control API creates or updates gets AWS's module instead.
A function deployed by a cdkd version without this feature gets the module on
its next code change.

## A changed custom-resource ServiceToken

`cdkd deploy` refuses to change a custom resource's `ServiceToken` in place.
CloudFormation refuses it too, with `Modifying service token is not allowed`.

The reason is that the handler owns whatever it created. If cdkd sent the
change as an update, only the new handler would hear about it. The old handler
would never receive a delete for what it created.

### How to move a custom resource to another handler

Give the resource a new logical id. In CDK that means a new construct id:

```ts
// Before:
// new CustomResource(this, 'Seed', { serviceToken: oldProvider.serviceToken });
new CustomResource(this, 'SeedV2', { serviceToken: newProvider.serviceToken });
```

The deploy then creates the new resource through the new handler and, after
the rest of the deploy succeeds, deletes the old resource through its old
handler. Calling `overrideLogicalId` on the
resource's `CfnResource` has the same effect.

No flag overrides the refusal. A resource named by `--recreate-via-cc-api` is
not refused, because that flag already deletes the old resource through the
recorded token and creates the new one through the template's.

### When the refusal happens

cdkd compares the token recorded in state with the token in the new template.
A `Ref` or `Fn::GetAtt` whose ARN did not change is not a change. Otherwise,
when the refusal happens depends on what cdkd can compare.

**The two tokens are different ARNs.** cdkd refuses before anything is
provisioned, and `--dry-run` refuses as well. No handler is called and state
is unchanged.

**The new token reads a resource that this deploy creates or replaces.** A
renamed Lambda function behind the custom resource, or a switch to a new
provider, is this case. cdkd refuses once that resource exists, before it
invokes the handler. The deploy fails and rolls back.

If the deploy was replacing the Lambda function, cdkd has already deleted the
old function by then, and the rollback creates it again from its record. If
that fails, or the function comes back under another name, the custom
resource's record names a function that no longer exists.

**The recorded token cannot be compared.** The recorded token is missing, or
it is the mask `***`, or it is a `{{resolve:...}}` reference. cdkd cannot
compare, so it refuses a deploy whose template changes the token.

If the handler did not change, edit `state.json` and put the ARN of the
handler that created the resource back as `ServiceToken`, then deploy again.
Use the ARN the resource was last deployed with. The ARN that the template
names now may be a different one.

**The token comes from a `NoEcho` parameter.** cdkd records such a token only
as `***`. A new parameter value is therefore not detected, and the update goes
to whichever handler the new value names. To have such a change refused, feed
`ServiceToken` from a plain value.

## An update that answers a new physical id

A handler can answer an `Update` request with a `PhysicalResourceId` that
differs from the one it was sent, for example when the id is derived from a
property that changed. CloudFormation treats that as a replacement: once the
whole stack update has succeeded, it sends the handler a `Delete` request for
the OLD id, with the OLD properties.

`cdkd deploy` does the same. It prints `Resource <id> was replaced: <old> ->
<new>`, and once every other change of the deploy has succeeded, it sends the
`Delete` for the old id. Until then the old id stays in the stack's state, so
a deploy that is killed before the `Delete` leaves it for the next
`cdkd deploy`, or for `cdkd destroy`, to delete. One exception: a record
holding the masked value of a `NoEcho` parameter is not kept, because only the
running deploy can re-resolve that value.

The old properties are the ones recorded in state, except at a position that
held a `NoEcho` parameter value: state keeps only `***` there, so cdkd sends
the parameter's value as the template binds it today. When that value has
changed since the old id was created, the `Delete` carries the new value,
where CloudFormation sends the old one.

- **The deploy fails.** No `Delete` is sent for the old id. The rollback goes
  back to it without calling the handler, as CloudFormation does, and once the
  rollback has completed the new id gets a `Delete`, with the properties it was
  made with. Where a rollback does send an `Update` (to a custom resource whose
  id did not move, or whose own `Update` failed, and in the cases listed under
  [Reversing a replacement](cli-rollback-internals.md#reversing-a-replacement)) and the handler answers a new
  id, that id is recorded and the one it moved off gets its `Delete` the same
  way, also under `cdkd rollback --revert-failed`. That `Delete` follows the rules below: it
  is not sent under `UpdateReplacePolicy: Retain` or `Snapshot`, nor for an id
  another record names; until it is sent the id stays in state, and one that
  fails warns and is retried by the next `cdkd deploy`. Nor is it sent while
  another resource still reads the id or an attribute the revert changed (one
  whose revert failed, or that `--orphan` or a `Retain` policy left in AWS, a
  replacement's new copy the rollback kept or could not delete, another moved-off id the rollback
  could not delete, a failed update AWS may have taken
  (for the whole rollback, even once it is reverted), in this stack or a nested one,
  and also when a rollback stopped midway is run again): the rollback warns
  and keeps the id in state, and the next `cdkd deploy` sends the `Delete`. When the id cannot be kept in state, the warning says it
  is no longer tracked, and what the handler made under it is yours to remove.
- **The `Delete` does not complete** (the handler answers `FAILED`, or the
  invoke fails). cdkd warns, naming the old id, and the deploy still
  completes, with exit code `2` unless `--allow-unaddressed`. This is the skip
  below: the old id is no longer tracked, so tear down what the handler made
  under it by hand.
- **`UpdateReplacePolicy: Retain`**, or **`Snapshot`** without
  `--skip-final-snapshot` (a custom resource takes no snapshot). No `Delete`
  is sent, and the old id is no longer tracked. Under `Snapshot` the deploy
  warns and exits `2` unless `--allow-unaddressed`.
- **cdkd cannot prepare the old properties** (re-reading a `NoEcho` value
  fails). No `Delete` is sent; cdkd warns naming the old id and exits `2`
  unless `--allow-unaddressed`. Tear down what the handler made under it by
  hand.
- **Another resource of the stack records the same physical id.** No `Delete`
  is sent; cdkd never deletes an id one of its records names.

## When a create fails

A handler can make something and then answer `FAILED`, throw, or never answer.
cdkd therefore sends it a `Delete`, as CloudFormation does. The request carries
the `PhysicalResourceId` the handler answered, or a generated one
(`<stack>-<logical id>-<random>`) when it answered none, so a handler must
accept a `Delete` for an id it does not know.

The `Delete` is sent:

- by the rollback of the failed deploy, before the handler itself is deleted;
- after `--no-rollback`, by `cdkd rollback --revert-failed`, by `cdkd destroy`,
  or by the next `cdkd deploy`, which sends it before the new `Create`, or
  before it deletes the handler if the resource left the template.

It repeats the `StackId` and properties of the `Create`. A property that reads a
`NoEcho` value is masked in the rollback journal. The next `cdkd deploy` and
`cdkd destroy` find the value again while the template still reads it from the
same input. Otherwise the `Delete` is skipped with a warning: under
`cdkd rollback`, which does not read the app, or once the resource left the
template.

No `Delete` is sent when AWS refused to deliver the `Create` (HTTP 4xx, for
example a missing `lambda:InvokeFunction` permission), because the handler never
ran, or when the resource's `DeletionPolicy` is `Retain`. If the `Delete` before a
new `Create` fails, the deploy goes on, names the old id and exits `2`.

## A skipped custom-resource delete

A deploy deletes a custom resource when the resource leaves the template, is
replaced, or is rolled back. To delete it, cdkd invokes the handler. cdkd
skips the delete, as `cdkd destroy` does, when:

- the handler answers `FAILED`;
- the invoke does not complete;
- the record holds no properties, or no `ServiceToken`;
- the recorded `ServiceToken` is the mask `***` or a `{{resolve:...}}`
  reference;
- a recorded property holds the mask `***` of a `NoEcho` value that cdkd could
  not resolve again.

What follows depends on why the resource was being deleted.

| Situation | Result |
| --- | --- |
| Removed from the template | The record is kept and the deploy exits `2`. |
| Replaced delete-first, or rolled back | The resource usually fails and the record is kept. |
| The other copy already exists | The skip only warns, and the surviving copy is no longer tracked. |

The third row covers a replacement that created the new resource first, an
update whose handler answered a new physical id (on a deploy or a rollback),
and a rollback that created the old resource again first. Tear the surviving copy
down by hand.

### A resource removed from the template

The next `cdkd deploy` sends the delete again. Before you run it, fix the
handler, or edit `state.json` and put the provider's ARN back as
`ServiceToken`.

If the handler's Lambda function no longer exists by then, that deploy drops
the record with a warning, and you tear down what the handler managed by hand.

`--allow-unaddressed` lets a deploy exit `0` in the meantime. `cdkd rollback`
has no such flag.

### Giving up on the delete

To stop tracking a resource that was removed from the template, drop only its
record:

```bash
cdkd state orphan MyStack --stack-region us-east-1 --resource SeedResource
```

See [one resource's record](cli-state-writing.md#removing-one-resource-from-the-record).

> [!CAUTION]
> Do not run `cdkd state orphan MyStack` without `--resource` here. It drops
> the record of every resource in the stack, so the next deploy creates them
> all again or collides with them. The whole-stack form is the remedy only on
> [`cdkd destroy`](cli-destroy.md), where the other records are already gone.

### A `ServiceToken` that is not a string

A `ServiceToken` can end up as something other than a string, such as an
intrinsic function that was not resolved. The fix depends on the operation,
because each operation reads the token from a different place.

| Operation | Reads the token from | Fix |
| --- | --- | --- |
| Create or update | The template | Fix the template and deploy again. |
| Rollback | The recorded value | Fix the template and deploy again. |
| Delete | The state record | Restore the ARN in `state.json`, or drop only that record with `--resource`. |

For a create, an update or a rollback, do not drop the record. Dropping the
record of a resource that the template still declares makes the next deploy
send the handler a new create.

## Related

- [`cdkd state`](cli-state.md): dropping one resource's record
- [cdkd destroy](cli-destroy.md): the same skip on `cdkd destroy`
- [`cdkd diff`](cli-diff.md): previewing what a deploy would change
- [cdkd deploy](cli-deploy.md): every deploy flag
