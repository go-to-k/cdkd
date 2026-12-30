---
title: cdkd validate
description: "Report the problems that would stop a cdkd deploy in one run: CDK validation plugins, construct annotations and cdkd's own checks, over every stack of the app."
---

# cdkd validate

`cdkd validate` reports the problems that would stop a deploy of your app, over
all its stacks, in one run. It is cdkd's counterpart of `cdk validate`.

> [!IMPORTANT]
> **Experimental.** `cdkd validate` follows `cdk validate`, and the AWS CDK CLI
> still marks that command unstable, so cdkd changes with it. From v1.0.0, an
> experimental feature is outside the
> [Compatibility Promise](public-contract.md#experimental-features): a minor
> release can change or remove it, and the release notes call that out.

```bash
# every stack of the app, Stages included
cdkd validate

# one stack, or one Stage
cdkd validate MyStack
cdkd validate 'MyStage/*'

# fail on warnings too
cdkd validate --strict
```

The command creates and changes nothing in AWS. It takes no stack lock,
publishes no assets and creates no CloudFormation change set.

## What it checks

| Section | What is reported |
| --- | --- |
| Validation plugins | What the CDK validation plugins of the app found, such as cdk-nag or CloudFormation Guard rules, and the template rules built into `aws-cdk-lib`. |
| Construct annotations | Errors, warnings and notes added with `Annotations.of(...)`. |
| Deploy checks | What makes [`cdkd deploy`](cli-deploy.md) refuse a stack before it changes anything, such as an unsupported type, an invalid property or a missing required one. Nested stacks are included. |

The deploy checks are the ones [`cdkd diff`](cli-diff.md) runs. They compare
the app with the stack's recorded state, so they need AWS credentials and the
state bucket. If the credentials or the bucket are missing, the other two
sections are still printed and the deploy checks are reported as errors.

A stack that cannot be checked is an error, and the other stacks are still
checked.

What it cannot find:

- **An error only AWS reports during the deploy**, such as a name that is
  taken or a missing permission.
- **What a deploy checks outside the template and the stack's own record**: an
  export that you remove or change while another deployed stack still imports
  it, and a cross-account reference to a stack that is not there.
- **An error that stops the synthesis itself.** The command then prints that
  error alone. An `aws-cdk-lib` too old to know the
  `@aws-cdk/core:failSynthOnValidationErrors` setting also stops there when a
  plugin reports an error.
- **A warning that `@aws-cdk/core:strictCfnValidateErrors` turns into an
  error.** It is printed as a warning, although the deploy's synthesis fails.
- **Deploy checks of a stack with a CloudFormation macro**, such as a SAM
  transform. Expanding a macro needs a change set, so the command warns and
  skips the deploy checks of that stack. `cdkd diff` runs them.

When you select some of the stacks, a validation plugin's error in another
stack is shown as a warning: it stops the synthesis, so it also stops a deploy
of the selected ones.

Like `cdkd deploy`, `cdkd validate MyStack` also checks the stacks `MyStack`
depends on, except one
[CloudFormation manages](mixed-estates.md#both-stacks-in-one-cdk-app). Pass
`--exclusively` (`-e`) to check only the stacks you name.

## Exit codes

| Exit | Meaning |
| --- | --- |
| `0` | No error. Warnings may have been printed. |
| `1` | At least one error, or a warning with `--strict`. |

The command judges a deploy that passes no flags. A refusal that a flag such
as `--force-stateful-recreation` lifts is an error here, and the message names
the flag. `cdkd diff` shows the same refusal as a warning. When the refusal
rests on a condition or a value that only the deploy can settle, it is a warning
here too.

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `[stacks...]` | every stack | Which stacks to check. Takes the patterns under [Selecting stacks](cli-list.md#selecting-stacks). |
| `--strict` | `false` | Exit `1` on warnings too. |
| `-e`, `--exclusively` | `false` | Check only the stacks you name, not the stacks they depend on. |
| `-a`, `--app <command>` | `CDKD_APP`, then `cdk.json` | The CDK app command, or a path to a synthesized assembly directory. |
| `--output <path>` | `cdk.out` | Directory to synthesize into. |
| `-c`, `--context <key=value>` | | Context values. Repeatable. |
| `--lookups`, `--no-lookups` | on | With `--no-lookups`, synthesis fails when the app needs a context lookup, instead of calling AWS. |
| `--use-cdk-bootstrap-assets` | `false` | Check a deploy that uses the CDK bootstrap asset storage. |
| `--no-cfn-fallback` | | Do not look up a cross-stack reference in CloudFormation when cdkd has no record of it, and check a dependency stack CloudFormation manages. |
| `--state-bucket <bucket>` | `CDKD_STATE_BUCKET`, then `cdk.json` | The state bucket. |
| `--state-prefix <prefix>` | `cdkd` | Key prefix for state files. |
| `--profile <profile>` | | AWS profile. |
| `--role-arn <arn>` | `CDKD_ROLE_ARN` | IAM role to assume for AWS API calls. |
| `--region <region>` | `AWS_REGION`, then your AWS profile | The region for a stack without `env.region`. See [Region resolution](cli-reference-region.md). |
| `-y`, `--yes` | `false` | No effect: the command asks nothing. |
| `--verbose` | `false` | Debug-level logging. |

## Related

- [`cdkd diff`](cli-diff.md): what a deploy would change
- [`cdkd synth`](cli-synth.md): the templates themselves
- [Exit codes](cli-reference-exit-codes.md)
