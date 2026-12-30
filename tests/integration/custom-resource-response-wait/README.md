# custom-resource-response-wait

How long cdkd waits for a custom resource handler to answer (#9809). CloudFormation
waits `ServiceTimeout` seconds, an hour without it.

1. A handler behind an SNS topic, created in the same deploy, gets its message and
   answers after 45 seconds. So does one that returns a value of its own and leaves
   the answer to another run.
2. A handler that never answers, with `serviceTimeout` 60 seconds: the deploy fails
   and rolls back within minutes, not after an hour.
3. `cdkd destroy` leaves nothing.
