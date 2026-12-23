# healthlake-datastore-create-rate

AWS HealthLake accepts one datastore create per minute per account and Region. It
can refuse a later one, and the handler reports that as an internal failure, so an
app with several datastores could fail on cdkd (issue #9027). cdkd now sends them
more than a minute apart.

- `CdkdHealthLakeDatastoreCreateRateExample`: three FHIR datastores with no
  dependency between them.
- `verify.sh` deploys them and checks that each create was sent once, that the
  sends are at least 60 seconds apart, and that all three are `ACTIVE`.
- It destroys the stack and checks that no datastore is left.

Allow about 15 minutes. Do not run it beside anything else that creates a
HealthLake datastore in the same account and Region.
