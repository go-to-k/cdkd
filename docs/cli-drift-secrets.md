---
title: "cdkd drift: secrets and redacted values"
description: "How cdkd drift compares a property that holds a secret, why some properties show *** in the report, and what --accept and --revert do with them."
---

# cdkd drift: secrets and redacted values

cdkd avoids storing secret values in its state file, so drift cannot compare a
secret property by reading state alone. For a property that refers to a
secret, drift fetches the secret to compare it. For a property that state
holds only as the mask `***`, drift cannot compare it at all. This page covers
both, and what `--accept` and `--revert` do in each case.

It applies to a stack with properties like this one:

```ts
new lambda.Function(this, 'Handler', {
  // ...
  environment: {
    API_KEY: SecretValue.secretsManager('prod/api-key').unsafeUnwrap(),
  },
});
```

## A property that refers to a secret

CloudFormation templates refer to a secret with a dynamic reference, a string
of the form `{{resolve:...}}`. cdkd state stores that string in place of the
value behind it. This covers `{{resolve:secretsmanager:...}}`,
`{{resolve:ssm-secure:...}}`, and `{{resolve:ssm:...}}` when it names a
`SecureString` parameter.

To compare such a property, `cdkd drift` fetches the secret, holds the value
in memory, and compares it with what AWS reports. A run without `--accept` or
`--revert` writes nothing back.

When AWS holds a different value, the report shows the property as drifted and
hides the AWS side:

```text
  ~ Handler (AWS::Lambda::Function)
    - Environment.Variables.API_KEY: {{resolve:secretsmanager:prod/api-key:SecretString:::}}
    + Environment.Variables.API_KEY: ***
```

The most common cause is a Secrets Manager rotation: the secret has a new
version and the deployed resource still carries the previous one. An edit
someone made by hand looks the same, and cdkd cannot tell the two apart, so it
prints neither value.

A state machine or Bedrock flow declared by `DefinitionString` is read back as
`Definition`, with its placeholders filled. cdkd finds each secret at its place
there: the report hides the text that holds one and still shows an edit of the
rest. A definition that `Fn::Join` builds over a value cdkd holds only as the
mask can be hidden whole.

cdkd does not compare what it hides, and names the resource as not compared:

- State holds some secrets only as `***`: a `NoEcho` value, or a part of a
  secret. For a definition filled by `DefinitionSubstitutions`, state keeps the
  text around each placeholder, so an edit of that text is reported as `***`
  with exit code `1`. `--accept` and `--revert` both refuse the masked value, so
  the exit code can stay `1` until you put the text back or deploy a change. The
  edit is only named where AWS adds members to the definition, other than the
  empty lists Bedrock adds to a flow. A replaced value is not seen.
- Where state does not keep that text, an edit of the string that holds such a
  secret is not seen. The exit code is `0`, or `2` where the comparison was
  already incomplete. This is a `DefinitionString`
  that holds the value itself, and an S3 body. On a state machine that Cloud
  Control manages, the whole definition is one string, so with an S3 body no
  edit of it is seen, and with `DefinitionSubstitutions` a copied state is not.
- When a place that held a secret is empty or holds other text, the secret may
  stand elsewhere: a state was renamed, moved or copied in AWS. The report then
  shows `***` for the new text or key name, and `--accept` does not write it.
  State cannot check a value it holds only as `***`, so a state that someone
  adds to such a definition is shown and refused in the same way.
- A definition whose secret ends its own JSON text is hidden whole, so an edit
  of it is not seen. The exit code is `0`, or `2` where the comparison was
  already incomplete. A flow with an object `Definition` still reports an edit,
  because AWS leaves its placeholders unfilled.
- A snapshot from an earlier version can hold such a secret in the clear, and
  nothing in it tells where. Drift hides that definition whole, with the cause
  `uncertifiedBaseline` and exit code `2`. Deploy a change to the resource to
  record a new snapshot. A snapshot this version wrote does not get this cause
  for what this rule hides.

The same applies to any property declared as JSON or YAML text that AWS reads
back as an object, such as `Content` of `AWS::SSM::Document` or a policy
document. A secret reference in it is found at its place, and an edit beside it
is reported. The document is hidden whole when the secret ends its own text or
stands in a key, or when AWS returns the document as text in another spelling
and a secret in it is under 4 characters or is held only as `***`. A snapshot
from an earlier version can hold a part of a secret or a `NoEcho` value in such a
document; drift hides that document whole until the next deploy that saves the
stack.

When AWS returns a secret as a number or `true` / `false`, such as a port, state
records the reference. Drift compares what it resolves to with the number.

Two moves of a value that state holds only as `***` are not detected, and the
report prints it:

- The value moved into a text that is public in state, and other new text took
  its old place.
- State holds the whole body as `***`, and the bare value was written inside an
  existing public text while its old place still holds it.

### What each result means

| AWS holds at the property | Reported as |
| --- | --- |
| The value the reference resolves to | Clean |
| Any other value | Drifted, AWS side `***` |
| Nothing, at a write-only property | Neither clean nor drifted |
| Nothing, at a property AWS returns | Drifted |
| Nothing, for the whole block | Drifted |

The third row is a write-only credential such as `MasterUserPassword`, as the
resource type's CloudFormation schema lists it. AWS never returns it, so its
absence means "cannot be checked" and cdkd does not call that drift.

The fourth and fifth rows are a value removed from AWS: one environment
variable deleted from a function, or all of them. That is reported. `--accept`
declines it, because accepting would delete the reference from state. Use
`--revert`, which writes the resolved value back.

### Permissions drift needs

Fetching the secret needs read access to it: `secretsmanager:GetSecretValue`,
or `ssm:GetParameter` with `kms:Decrypt` on the parameter's key.

Without that access, or when the secret has been deleted, cdkd warns and
carries on. The secret properties of that one resource are listed as
[not compared](cli-drift-not-compared.md), and every other resource is checked
as usual.

### `--accept` and `--revert` on a secret property

`--accept` declines a drifted secret property and says so in the plan. It will
not write `***` into state, and it will not write a value it cannot identify.
The drift keeps being reported.

`--revert` fetches the secret first, so the resource receives the secret
value. It does not receive the `{{resolve:...}}` text.

### A rotated secret inside a JSON document

State keeps a JSON document with the reference in it, such as
`{"user":"app","password":"{{resolve:...}}"}`, but not whether the template
escaped the value there: `Fn::ToJsonString` does for some values, and `Fn::Sub`
never does. When the secret now holds a quote, a backslash or a control
character, cdkd cannot tell which text AWS should hold. Drift then warns and does
not compare the secret properties of that resource, and `--revert` does not
write to it. A rollback, and another stack that reads the document from an
output, refuse in the same way. The secret version the last deploy used is not
affected.

Run `cdkd deploy` for the stack, which writes the document from the template, or
give the secret a value without those characters.

### Finding out whether state holds a secret in plaintext

`cdkd drift` does not answer that question. Use
[`cdkd scrub`](cli-scrub.md):

```bash
cdkd scrub --dry-run --fail
```

## Redacted (`NoEcho`) baselines

Some properties in state hold the literal mask `***` with no reference behind
it. cdkd writes the mask when a value is secret but there is no
`{{resolve:...}}` string it could store in its place. Drift has nothing to
compare against at such a property.

How drift reports it depends on where the mask came from:

| Source of the mask | Effect on drift |
| --- | --- |
| A `NoEcho` custom-resource response value used in a property | Listed as `noEchoParameter` |
| A value an intrinsic derives from a secret: an `Fn::Split` piece, a `Fn::Join` / `Fn::Sub` over one, the `Fn::Base64` encoding of a secret such as a `UserData` script, a secret imported from another stack's output | Listed as `derivedSecret`, also where an older cdkd masked the position without naming it |
| A `NoEcho` template parameter | Listed as `noEchoParameter` |
| A secret AWS returns in a property the template does not set, including one the template removed and AWS kept | Listed as `maskedEcho` |

When such a value sits in a list element, such as the `Input` of an event rule
target, AWS may return the list in another order. cdkd then masks that member
in every element, and any member the template does not set, and compares the
rest: a changed `Arn` or `RetryPolicy` is drift. The report shows the whole
list as `***`, `--accept` declines it, and `--revert` refuses the resource
unless cdkd can match each element. A snapshot an older cdkd wrote holds the
whole list as the mask until a deploy that changes the resource or a `cdkd state
refresh-observed`; until then the list is named as not compared.

An EC2 instance's own `UserData` holding the mask is the exception to the
second row: drift does not read it back and does not compare it.

### A mask that is reported as drift on every run

This applies to the second row in a record whose position is not recorded as
derived and whose masked property has no fingerprint (one an older cdkd wrote,
until a `cdkd deploy` saves it again). It also applies to a custom-resource
value in a record that an older cdkd wrote, until a `cdkd deploy` that changes
something in the stack saves the record again. State holds the mask and AWS
holds the real value, so the two never match. The report prints `***` on both
sides:

```text
  ~ Handler (AWS::Lambda::Function)
    - Environment.Variables.TOKEN: ***
    + Environment.Variables.TOKEN: ***
```

A run without `--accept` or `--revert` exits `1` every time, and no deploy
clears it. cdkd reports the property because the live value is readable and
cdkd cannot say whether it is the right one.

The two flags treat the masked property like this:

- `--accept` declines it.
- `--revert` keeps the value AWS has there.
- `--revert` refuses the whole resource, and exits `2`, in two cases: AWS
  reports nothing at the property, or the mask sits in a list whose elements
  cdkd cannot match to the recorded ones.

For a custom-resource value, deploy a change to the stack once: the save
names the position, and the property is then listed as not compared. For a
derived secret whose record has no fingerprint of the masked property, deploy a
change to the resource once: the property is then listed as `derivedSecret`.

When `--revert` refused because AWS reports nothing at the property, the
custom resource has to supply the value again. Change a property of the custom
resource and redeploy, so that its handler runs. A nonce property is the usual
way.

A property whose real value is the string `***` is treated the same way; see
[Secrets in state](state-management-secrets.md#custom-resource-responses-marked-noecho). How
cdkd matches list elements, and the remaining refusal cases, are in
[cdkd drift internals](cli-drift-internals.md#redacted-noecho-baselines).

### A mask from a `NoEcho` template parameter or custom-resource value

The first and third rows behave differently. State records where the mask
sits, also when the value is part of a longer string such as a connection
URL. The resource is listed as not compared, with the cause `noEchoParameter`
and the path of the property. Every other property of the resource is
compared, and the exit code is not affected. One case is not recorded: a list
whose elements cdkd cannot pair with the template's (an element dropped by
`AWS::NoValue`) and that is only partly masked. That property is reported as
drift on every run, as in the previous section.

### A masked value that moves to another key

State holds only `***` for such a value, so cdkd knows it by its place alone.
When that place is empty in AWS, for example because someone renamed an
environment variable, any new text or key name in the same top-level property
can be the value. Drift reports those as `***` with exit code `1`, and
`--accept` declines them. `cdkd import` and `cdkd state refresh-observed` leave
that property as state had it and say so, and drift goes on reporting it. So
does an `--accept` that starts a snapshot. To clear the report, undo the change
in AWS, or deploy a template that declares it. A place that AWS never returns
does not count as empty.

**In a list**, a name or an index does not tell which item holds the value: a
person can rename the item and give its old name to another one. So cdkd takes
the value as known only while nothing else in the list changed. After an edit of
any other text there, a new or a copied item, a new name, or a removed item,
drift shows the new texts as `***`. If the resource has a snapshot, the commands
above leave the property as state had it. New numbers under 4 digits, `true` and
`false` are shown and saved.
A `{{resolve:...}}` reference that drift can resolve is told by its value, so
these rules do not apply to it. Drift still reports a list that holds a secret as
one change, with `***` for the list.

When the first snapshot of a resource starts, AWS may return such a list in
another form than the template: with defaults and items of its own, or with a
name in lower case or a principal as an ARN. While the masked value stands at
its member, cdkd saves the list. A text the template declares is saved as AWS
returned it, also in another case or with a trailing dot. Of the other texts and
numbers, cdkd saves those of items it can pair with the template, and `***` for
the rest. The command says so, and drift lists them as not compared. The
property is left as recorded where the masked value is missing, where another
declared text of the same member changed, or where a new key is one that AWS
does not add, such as one with a digit in a map.

An item added at the member of the masked value, such as a tag beside a tag that
holds one, can be the item of the value under another name. A first snapshot
saves its text as `***`, so drift lists it as not compared and does not report a
later edit of it. The same holds with the snapshot of an ordinary deploy when the
masked value is a part or an encoding of a secret, such as its base64 form: the
deploy saves the text of that item as `***`, and `cdkd state refresh-observed`
keeps it masked.

An earlier version could save the value in the clear in such a list. Drift
compares that snapshot as it is, reports a difference with exit code `1` and
shows the texts that may be the value as `***`. A command that saves the
snapshot again masks the texts at the member of the value that the template does
not declare, so a later edit of an item AWS added there is not reported either.

While every masked value stands at its place, a key someone adds beside it is
shown as it is. cdkd reads the value AWS holds there, so a copy of it is
withheld too, also in another property.

Drift resolves a `{{resolve:...}}` reference, so it knows the value also when its
place is empty or holds another text. It withholds only these new texts and key
names of the same top-level property:

- A text that holds the value, or its base64, URL or JSON encoding.
- Where the place is empty or changed, or is in a list, also a text of 4
  characters or more that is itself a part of the value. If the value is a JSON
  document, also a text that holds one of its members of 4 characters or more, or
  the base64, URL or JSON encoding of that member.

Other forms are printed, and `--accept` saves them in the clear: a part of a value
that is no JSON document inside a longer text or encoded, or another encoding,
such as hex. While the value stands at its place in a map, so is any copied part,
such as the `password` member of a JSON secret under a new key.

`--accept` saves the other texts of the property, and declines only the removal
of the reference. The rule for an empty place still applies where the value may
not be the one AWS holds:

- Drift cannot resolve the reference, or the secret was rotated after the deploy
  that sent it. AWS then still holds the older value, so new texts beside an
  empty place show as `***`.
- State names no version of the secret, as in a record that a deploy did not
  write again since. Drift shows a new text there, but `--accept` does not save it.

These cases are not detected. The report prints the value, and a command that
reads AWS again can save it:

- A value that left for another top-level property, or whose old place holds a
  new value. Within one list such a move is detected, but not a move out of the
  list to a new key or text beside it.
- A value under 4 characters that was copied into a longer text or key name.
- `true`, `false` or a number under 4 digits that was copied elsewhere while
  its own place still holds it.
- Without a snapshot, a copy that AWS itself keeps outside the declared place,
  once AWS no longer returns the value at the declared place.
- In a first snapshot of a list, a value that someone moved to another member the
  template declares, while a new text stands at its own place. It is saved in the
  clear. An exchange with a text the template declares is detected. A value used
  as a new key is saved too if it is spelled like a property name, such as
  `DbToken`, or in a map as words without a digit.
- A secret that was rotated after the deploy, where the old value of its
  reference moved and state names no version of it, or a new text stands at its
  place.

One edit is not reported at all: where the snapshot holds `***` for every item
of a list, because AWS returned it in a form cdkd could not pair with the
template, an edit of a public item there stays silent until the next deploy that
changes the resource.

`cdkd import` and `cdkd state refresh-observed` do not resolve references. They
save the value of a reference in the cases of the first item above, although
drift withholds it.
Rotate the secret in that case.

## A masked position cdkd could not certify

A mask can also appear where the template did use a `{{resolve:...}}`
reference. A stack adopted with `cdkd import` can show this on its first
`cdkd drift`.

It comes from how cdkd records the snapshot of a resource. AWS returns the
decrypted secret, and cdkd replaces it with the reference from the template,
matching the two by position, and the items of a list without a name by what they
declare. When cdkd cannot line the AWS response up with
the reference, it writes `***` so that no secret can end up in state. That
happens in these situations:

- AWS restructures the property.
- AWS reorders a list, and nothing beside the secrets tells its items apart, or
  another value in it differs from the template.
- AWS changes the case of a name, such as `db` returned as `DB`.
- A `cdkd import` recorded a raw `Fn::Join` object.
- A deploy left the property as AWS holds it, as when it changes only a tag, and
  AWS holds an earlier value of the secret or a value set outside cdkd, or a list
  with the secret holds an item that the template does not have.
- A Step Functions definition read back with a key the stored definition does
  not spell, such as a state named by a `DefinitionSubstitutions` secret. The
  whole `Definition` is masked, and stays masked after a deploy, so it remains
  not compared.

### What drift reports

When the mask is the only difference at that position, the resource is listed
as not compared with the cause `uncertifiedBaseline`, and a run without
`--accept` or `--revert` exits `2`. `--accept` writes nothing there, and
`--revert` sends AWS its own value back unchanged.

When anything else differs there, such as an edited neighbouring value or a
list that was resized or reordered, the property is reported as drifted with
the AWS side masked. `--accept` declines it, and `--revert` often refuses the
whole resource.

The rest of the resource is compared as usual. A secret that changed exactly
at a masked position cannot be seen.

### Clearing the mask

Run `cdkd deploy`, even one that changes nothing:

```bash
cdkd deploy MyStack
```

At the start of every deploy, cdkd reads each such resource again. Where the
value AWS holds is exactly what the reference resolves to, cdkd replaces the
mask with the reference. It also puts back other text that was masked beside the
secret:

- Text the template declares, where AWS still returns it.
- An empty value, `true` or `false` that only AWS added, and the names of members
  only AWS added, when AWS holds the current value of every secret of the
  resource and state knows of no other secret in that property. An earlier change
  there could not be seen, so the deploy prints a warning that names the property.

Any other text or number that only AWS added stays masked: it can be a secret
from before a rotation, which cdkd no longer knows.

A deploy that records a missing snapshot without reading the secrets can leave
such a mask itself. The next `cdkd deploy` clears it.

Three limits apply:

- A secret that was rotated since the resource was last deployed keeps its
  mask. It clears on a deploy that creates or updates that resource.
- `cdkd state refresh-observed` clears a mask only where it can match the list.
- A resource whose only snapshot is a raw `Fn::Join` or `Fn::Sub` object is
  refused by `--revert`, which exits `2`. The same `cdkd deploy` fixes it.

The property shapes that produce the mask, and the rules of the re-read, are
in
[cdkd drift internals](cli-drift-internals.md#a-masked-position-cdkd-could-not-certify).

## A value that names a resource named from a secret

A resource can take its name from a secret, for example an IAM role whose
`RoleName` is a `{{resolve:secretsmanager:...}}` reference. The name then
prints as `***` wherever drift shows it, inside an ARN or URL too
(`arn:aws:iam::123456789012:role/***`). That covers the provider's `--verbose`
lines and a failed read's warning. It also covers a drifted value in the
report, `--json` and the `--accept` / `--revert` plans, such as an instance
profile's `Roles` holding that role's name.

Only the display is masked. The comparison uses the real value, and
`--accept` writes the real value AWS reports into state.

## Tokens that are not references

A `{{resolve:...}}` string that cdkd does not resolve is either text that only
looks like a reference, or a reference to a service AWS added after this cdkd
release. Drift cannot compare the property. It lists the resource as not
compared with the cause `unresolvedToken`, and a warning names the string once
per resource. The exit code is not affected.

`--revert` meets such a string when another property of the same resource
drifted. It then does one of two things at the string's position: it leaves
the live value unchanged, or it writes the string literally, as `cdkd deploy`
would. The warning printed before the confirmation prompt says which. The
rules are in
[cdkd drift internals](cli-drift-internals.md#tokens-that-are-not-references).

### Literal `ssm-secure` text left in AWS by an older cdkd

Older cdkd releases did not resolve `ssm-secure` references. A resource one of
them deployed can hold the literal `{{resolve:ssm-secure:...}}` text in AWS.

`cdkd drift` reports it for a property it can read back, and `--revert` writes
the resolved value. A write-only property such as `MasterUserPassword` cannot
be read back, so it needs one deploy that updates it.

## Related

- [`cdkd drift`](cli-drift.md): the report, the exit codes and the options
- [cdkd drift: what was not compared](cli-drift-not-compared.md): the `noEchoParameter`, `uncertifiedBaseline` and `unresolvedToken` causes
- [`cdkd scrub`](cli-scrub.md): finding and removing secret plaintext in state
- [State Store](state-management.md): how state stores secret values
- [cdkd drift internals](cli-drift-internals.md): the rules behind the edge cases
