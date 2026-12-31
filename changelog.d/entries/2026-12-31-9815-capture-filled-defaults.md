- **`cdkd drift --revert` no longer refuses a property because AWS filled in a default or spelled a value its own way**
  (issue [#9815](https://github.com/go-to-k/cdkd/issues/9815)). After an update cdkd compares AWS's read with what it
  sent, and `--revert` refuses a property that read did not show. A list was compared whole, so a member AWS adds to an
  entry (the Service Connect names and the volume file system of an ECS service, the `Market` of an EMR task group)
  marked every change of that property, and a later change by hand could not be reverted. Such a member no longer
  counts, on any type, in or out of Cloud Control, unless the last template named it or AWS showed it before cdkd set
  the property. The spellings and defaults `cdkd drift` already folds are now also accepted, unless the fold makes the
  earlier value equal to the sent one, hides a member the two sides hold differently or leaves one the template dropped. For a KMS alias that AWS answers
  with its key (a Lambda MicroVM image), `--revert` asks KMS which key the alias names; a deploy makes no new AWS call.
  In the other direction, the mark of a value AWS applied late now survives a deploy that does not send the property,
  where `--revert` used to undo the applied update. A mark an earlier version left on a filled-in list is still
  refused once: the next `cdkd deploy` or `cdkd drift --accept` clears it. New `src/deployment/shown-spelling.ts` and
  `src/cli/commands/drift/saved-alias-write.ts`; the list rule is in `src/deployment/aws-filled-members.ts`. A test
  drives every list of every type in the registry schemas. Fixtures `ecs-service-update-props`, `emr-cluster`.
