# cross-stack-export-in-use

A producer deploy that changes or removes an export a consumer still imports
via `Fn::ImportValue` is refused before any resource change, as CloudFormation
refuses it ([#6088](https://github.com/go-to-k/cdkd/issues/6088)). The same
change deployed together with its consumer (`deploy --all`) goes through,
including the "deadly embrace" case where the consumer drops its reference and
the producer drops the resource in one run.

Before that deploy, `cdkd diff` over the producer and its consumer previews the
consumer against the producer's new exports
([#6796](https://github.com/go-to-k/cdkd/issues/6796)): a consumer IAM role
named after the imported queue name is listed by `--fail-on destructive` as
replaced, and so is an IAM role named after an exported attribute the
producer only updates in place (an SSM parameter's `Value`)
([#8789](https://github.com/go-to-k/cdkd/issues/8789)).

A queue named from a parameter's value is replaced only once the deploy knows
that value. The producer alone is refused then, before the queue is touched,
and the parameter is rolled back
([#8949](https://github.com/go-to-k/cdkd/issues/8949)).

Two pairs have no `addDependency` ([#9250](https://github.com/go-to-k/cdkd/issues/9250)).
One exports under `Fn::Sub '${AWS::StackName}-QueueArn'` and imports the
literal name: cdkd orders the consumer after the producer, and `deploy --all`
moves it to the replaced queue's ARN. The other imports through
`Fn::Select` / `Fn::Split`, which only the deploy resolves: deploying both
together with a renamed queue is refused, naming the consumer as one nothing
orders after the producer.

An export that reads a nested stack's output
([#9690](https://github.com/go-to-k/cdkd/issues/9690)) lets the producer deploy
alone when an edit inside the nested stack leaves the exported queue URL as it
is, and refuses it when the nested stack brings another queue.

Run: `/run-integ cross-stack-export-in-use`
