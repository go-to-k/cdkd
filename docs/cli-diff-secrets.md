---
title: "cdkd diff: secrets and NoEcho values"
description: "Why cdkd diff prints *** or withholds a value, what it shows for secret references and NoEcho parameters, and what a hidden value can hide."
---

# cdkd diff: secrets and NoEcho values

`cdkd diff` does not print a secret that reaches your template as a secret
reference or a `NoEcho` parameter, and it does not look such a secret up. In
its place the output shows the reference, the mask `***`, or a placeholder.
This page explains each thing you can see there, and what a hidden value means
for the changes the diff reports.

> [!WARNING]
> There is one exception. An attribute that is itself a credential, such as a
> Cognito user pool client's `ClientSecret`, can be printed in clear text: in
> the rows, in `--json`, and in the `--verbose` log. Read
> [An attribute that is a credential](#an-attribute-that-is-a-credential)
> before you send diff output to a log other people can read.

## Secrets and `NoEcho` values in the output

A secret reaches a template in two ways, and the diff shows them differently.

A **secret reference** is a `{{resolve:...}}` string that names a secret in
Secrets Manager or SSM. The diff prints the reference itself on both sides and
does not look the secret up:

```text
  [~] Database (AWS::RDS::DBInstance)
      - MasterUserPassword:
          old: "{{resolve:secretsmanager:prod/db-old:SecretString:password::}}"
          new: "{{resolve:secretsmanager:prod/db:SecretString:password::}}"
```

Because the diff does not look the secret up, it cannot show a **piece** of
one. A property changed to `Fn::Select [0, Fn::Split ["-", <reference>]]` is
shown with that expression as its new value, and an output changed that way as
`***`. The deploy looks the secret up. If the piece equals what the resource
already holds, because the secret has no `-`, it sends and replaces nothing.

A **`NoEcho` parameter** is a template parameter declared with
`NoEcho: true`. Wherever its value is used, the diff prints `***`. That covers
resource properties, outputs, export names, `--json`, and the `--verbose`
log.

### What each placeholder means

| You see | Meaning |
| --- | --- |
| `***` | A `NoEcho` parameter supplied the value, or the template now names a secret here and the state record holds plain text as the old value. |
| `(previous NoEcho value)` | The old value is hidden. |
| A placeholder that points at `cdkd scrub` | An output's old value is withheld. |
| `app-*** (name masked: it contains a secret)` | An export name contains a secret. |
| `<name withheld: contains a secret>` | An export name is hidden entirely. |

The three in the middle need a sentence each:

- `(previous NoEcho value)` appears as the old side of a change when the state
  record was written before state schema `version: 11`. Such a record still
  holds the old value, and the diff prints neither side.
- The `cdkd scrub` placeholder appears when an output's stored value may be
  secret plaintext that an older cdkd wrote. The change is still reported.
  Running [`cdkd scrub`](cli-scrub.md)
  repairs the state record, and the value is shown again.
- An export name is withheld entirely when masking part of it would not hide
  the secret.

The rules that decide when a value is withheld are in
[cdkd diff internals](cli-diff-internals.md#withheld-previous-values).

## A changed `NoEcho` value is not shown as a change

cdkd state stores `***` wherever a `NoEcho` parameter supplied a value, and
the diff does not read AWS. So when you change the value of a `NoEcho`
parameter, the diff has nothing to compare and reports no change for the
resources that use it.

The deploy does make the comparison. The diff tells you so with one line per
stack:

```text
N unchanged resource(s) read a NoEcho parameter, whose value state holds only as ***: the deploy compares it with AWS, and updates a resource whose value changed.
```

That line is informational. `--fail` does not count it as a change.

How state stores these values is under
[Secrets in state](state-management-secrets.md#noecho-parameters).

## Values that are masked although they are not secret

The diff decides what to mask by comparing values. Any value equal to a
`NoEcho` parameter's value is printed as `***`, wherever it appears.

With a short `NoEcho` value such as `1` or `true`, unrelated properties that
happen to hold the same value are masked too. A line whose new side is masked
also hides its old side.

The limits of this masking are in
[cdkd diff internals](cli-diff-internals.md#withheld-previous-values).

## A property stored as `***`

Some properties carry a secret in a form that cdkd cannot store as a
reference. The usual example is EC2 `UserData` that wraps a `{{resolve:...}}`
reference in `Fn::Base64`: the encoded text is no longer a reference, so state
stores `***` for the whole property.

The diff cannot compare the values of such a property. It can still see when
the template around the secret changed, and it marks the line:

```text
      - UserData: [masked input or expression changed]
          old: "***"
          new: "***"
```

The note appears when the expression around the reference changed, or when a
non-secret input the expression reads changed. The deploy sends the property
again.

## An attribute that is a credential

A property can read a credential attribute through `Fn::GetAtt`, such as an
`AWS::IAM::AccessKey`'s `SecretAccessKey` stored into a Secrets Manager
secret. When the state record holds that attribute, the diff prints `***`
wherever its value appears, on both sides, and still reports the change:

```text
  [~] KeySecret (AWS::SecretsManager::Secret)
      - SecretString: [replacement propagated]
          old: "***"
          new: {"Fn::GetAtt":["Key","SecretAccessKey"]} (known after deploy)
```

An attribute counts as a credential when its name says so and its value has at
least 16 characters, or when cdkd knows the type's attribute holds one. cdkd
knows from a list built over every `Fn::GetAtt` attribute in the AWS resource
specification: each one whose name could name a credential (`Key`, `Token`,
`Value`, ...) is classified by hand, and a new one fails cdkd's build until it
is. An AppSync API key's `ApiKey` and an IVS ingest configuration's `StreamKey`
are credentials by that list; a KMS key ARN is not. The name is read with its path (`MasterUserSecret.SecretArn`):
it says so when it contains `Secret`, `Password` or `Credential` and does not
end in `Arn`, `Id`, `Name`, `Url`, `Alias` or `Status`. A plural list name
(`SecretArns`) does not end in one of those, so its values are masked too.

The credential stays masked after it leaves its stack through an Output:

- A nested child's Output built from it, read by the parent through
  `Fn::GetAtt` on the child's `Outputs.<Key>`, prints `***` in the parent's
  diff. A deploy records on the parent's nested-stack row which outputs of
  the child hold a credential, and records an empty list when none does. When
  the diff reads an output the row's list does not name, and the list is
  missing (an older cdkd deployed the row) or names other outputs, the diff
  reads the child's state once to find out. With `--recursive` that read also
  serves the child's own diff. A child whose state cannot be read is named in
  a warning.
- A producer's export or output holding it, read by a consumer through
  `Fn::ImportValue` or `Fn::GetStackOutput`, prints `***` in the consumer's
  diff. The diff reads each producer's state once for this.

`cdkd local` refuses to pass such an output to a container, as it refuses the
child's own attribute. For a row with no such list, or one that names other
outputs, it reads the child's state once when it loads the parent's.

One case prints a credential in clear text. It applies when the diff reads an
attribute from AWS because the state record lacks it, and the attribute is
itself a credential that AWS returns unmasked. A Cognito user pool client's
`ClientSecret` is an example. The value appears in the rows, in `--json`, and
in the `--verbose` log.

This affects records an older cdkd wrote and records imported with
`--migrate-from-cloudformation`, because those can lack the attribute. See the
warning under
[A state record missing an attribute](cli-diff-state-records.md#a-state-record-missing-an-attribute).

## Related

- [`cdkd diff`](cli-diff.md): the text output, the exit codes and the options
- [cdkd diff: nested stacks](cli-diff-nested-stacks.md): nested-stack parameters that hold a secret
- [`cdkd scrub`](cli-scrub.md): repair state records holding plaintext secrets
- [State Store](state-management.md): how state stores secret values
