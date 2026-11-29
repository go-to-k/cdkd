# cross-stack-early-delete-consumer

`cdkd deploy` of a producer and its consumer in one run, where the producer
renames a Lambda function that has a `currentVersion` and an alias whose ARN
the consumer imports. The rename replaces the function and the alias and
removes the old version, which the old alias still points at. The consumer
then fails and rolls back
([#7204](https://github.com/go-to-k/cdkd/issues/7204)).

The producer's cleanup phase, which deletes the old alias before the removed
version ([#6977](https://github.com/go-to-k/cdkd/issues/6977)), waits for the
consumer ([#7012](https://github.com/go-to-k/cdkd/issues/7012)), removed
resources included ([#7209](https://github.com/go-to-k/cdkd/issues/7209)).
When the consumer fails, both stay, and the rolled-back consumer names a live
alias. The next deploy, whose consumer succeeds, deletes both and exits 0.

Run: `/run-integ cross-stack-early-delete-consumer`
