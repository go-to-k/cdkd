---
title: Read Stack Outputs
description: "How cdkd resolves CDK CfnOutput values, prints them after a deploy and stores them in the stack's state record, and where that differs from CloudFormation."
---

# Read Stack Outputs

A stack output is a value a stack publishes after it is deployed, such as a
bucket's ARN or an API's URL. You declare one with a CDK `CfnOutput`. With
cdkd it works as it does with CloudFormation: the value is resolved during
the deploy and printed at the end.

The one difference is where the value is kept afterwards. CloudFormation
keeps outputs on the stack. cdkd keeps them in the stack's state, the JSON
file in S3 where it records what it deployed.

## Declare, deploy, read

Declare the output in your CDK code as usual:

```ts
new cdk.CfnOutput(this, 'BucketArn', {
  value: bucket.bucketArn,
  description: 'ARN of the bucket',
});
```

`cdkd deploy` resolves the value and prints it after the deployment summary,
in the format the AWS CDK CLI uses:

```text
Outputs:
  MyStack.BucketArn = arn:aws:s3:::actual-bucket-name-xyz

✓ Deployment completed successfully
```

cdkd also saves the value under `outputs` in the stack's state file:

```json
{
  "outputs": {
    "BucketArn": "arn:aws:s3:::actual-bucket-name-xyz"
  }
}
```

You can read it back later, from any directory and without the CDK app:

```bash
cdkd state show MyStack          # outputs and resources, human-readable
cdkd state show MyStack --json   # the whole record, for a script
```

An output holding an AppSync API key (`Fn::GetAtt` of an
`AWS::AppSync::ApiKey`'s `ApiKey`) is printed as `****<last 4>` there:
[AppSync API keys are masked](cli-state.md#appsync-api-keys-are-masked).

## Preview output changes

Run `cdkd deploy MyStack --dry-run` to check what would change. When the
resources stay the same, cdkd counts added, changed and removed output keys.
These counts include export aliases. It also reports export names added and
removed, even when an output keeps its value and uses its own name as the export.

When only outputs change, the preview omits their values and leaves the
outputs file and export index untouched.

If an output value or export name is uncertain, cdkd reports that some outputs
could not be resolved. It still counts the changes that hold however those
outputs resolve, and labels them as partial:

```text
No resource changes. Partial counts, without the unresolved outputs. Output keys (including export aliases): 0 added, 1 changed, 0 removed. Exports: 0 added, 0 removed.
No resource changes. Some outputs could not be resolved.
```

Partial counts leave out:

- the unresolved output itself
- an export alias added or changed, because a deploy refuses an export name that
  contains a secret an unresolved output reads
- a removal that an unresolved output could turn out to cancel by exporting that
  name
- a value that replaces a stored secret, because an unresolved output may
  resolve to the same secret

With no certain change, only the second line appears. If a deploy also fails to
resolve an output, it can keep all the previous outputs, so a counted change may
wait until every output resolves.

For example, an output that reads another stack in the same dry run may
depend on a value that deploy has yet to publish. A secret lookup that
failed on the last deploy can also leave an output or an export name
uncertain. Use
[`cdkd diff MyStack`](cli-diff.md) for a breakdown by output.

## Write outputs to a file

`--outputs-file` (`-O`) writes every deployed stack's outputs to a JSON file,
as `cdk deploy --outputs-file` does, so a script can read them without parsing
the console:

```bash
cdkd deploy --all --outputs-file cdk-outputs.json
```

```json
{
  "MyStack": {
    "BucketArn": "arn:aws:s3:::actual-bucket-name-xyz"
  }
}
```

| Behavior | Detail |
| --- | --- |
| Key | The stack's CloudFormation name. A stack without outputs gets no entry. Two stacks sharing a name in different regions share one key, and the one deployed last wins. |
| Existing file | Replaced, not merged. Missing parent directories are created. |
| A stack fails | The file is still written, with the stacks that did deploy. |
| `--dry-run` | No file is written. |
| `cdk.json` | `"outputsFile": "cdk-outputs.json"` sets the path; the flag wins. |
| Masked values | Written as `***`, as printed; the AWS CDK CLI writes the real value. See [Secrets in outputs are masked](#secrets-in-outputs-are-masked). |

[Connect a Frontend to Your Stack](frontend-outputs.md) shows how to turn the
file into a web frontend's configuration.

## Differences from CloudFormation

| | CloudFormation | cdkd |
| --- | --- | --- |
| Where outputs are stored | On the stack | In the stack's state file in S3 |
| How to read them | `aws cloudformation describe-stacks` | `cdkd state show MyStack` |
| Printed after a deploy | Yes | Yes |
| `Ref`, `Fn::GetAtt` and other intrinsics | Resolved to real values | Resolved to real values |
| An output fed by a `NoEcho` parameter | Printed in the clear | Stored and printed as `***` |

The state file for `MyStack` in `us-east-1` is at
`s3://<bucket>/cdkd/MyStack/us-east-1/state.json`.

## Secrets in outputs are masked

cdkd does not write a secret into an output. It stores and prints `***` when
the output's value comes from one of these:

- a `NoEcho` parameter,
- a `{{resolve:...}}` reference to a secret,
- a `NoEcho` attribute of a custom resource.

This affects a stack that reads such an output from another stack. The
reading stack gets the real value only when both stacks are deployed in the
same `cdkd deploy` run. An output is published data, so keep secrets out of
outputs.

## Related

- [Use Another Stack's Outputs](cross-stack-references.md): using another stack's
  outputs
- [Connect a Frontend to Your Stack](frontend-outputs.md): feeding outputs to a
  web frontend
- [State Store](state-management.md): the state file that holds them
- [`cdkd state`](cli-state.md): `cdkd state show` and its flags
