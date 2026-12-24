# state-destroy-consumer-order

`cdkd state destroy`, given a producer before the stack that imports its
export through `Fn::ImportValue`, destroys the consumer first and then the
producer, as `cdkd destroy` orders them from the app
([#9137](https://github.com/go-to-k/cdkd/issues/9137)). The consumer imports
by export name, so the stacks carry no manifest dependency and the order comes
from the imports recorded in state.

## Resources

- `CdkdStateDestroyOrderProd`: an SNS topic and its exported ARN.
- `CdkdStateDestroyOrderCons`: an SQS queue subscribed to that topic through
  `Fn::ImportValue`.

## Steps

1. Deploy the producer, then the consumer.
2. `cdkd state destroy CdkdStateDestroyOrderProd` alone is refused (exit 2)
   with the active-import message, and the topic stays.
3. `cdkd state destroy CdkdStateDestroyOrderProd CdkdStateDestroyOrderCons`
   exits 0 and prepares the consumer first.
4. The topic, the queue and both state records are gone.

```bash
./verify.sh
```
