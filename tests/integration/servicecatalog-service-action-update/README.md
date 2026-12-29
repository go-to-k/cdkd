# servicecatalog-service-action-update

A Service Catalog service action whose definition declares no `AssumeRole` runs
with the end user's permissions. AWS then reads the definition back with an
`AssumeRole` entry that has no `Value`, which the resource schema requires.
Cloud Control sends its read model back with an update, so it refuses every
update until cdkd sends it again with the definition the template declares
([#9628](https://github.com/go-to-k/cdkd/issues/9628)).

`verify.sh` deploys the action, changes only its description, checks that
`cdkd diff` and `cdkd drift` then report nothing, changes the description by
hand, reverts it with `cdkd drift --revert`, and destroys the stack.

About 2 minutes.
