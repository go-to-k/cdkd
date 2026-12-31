// Uses up the account's DescribeDeliveryStream rate (5 per second) until it is stopped.
import { DescribeDeliveryStreamCommand, FirehoseClient } from '@aws-sdk/client-firehose';

const client = new FirehoseClient({ region: process.argv[2], maxAttempts: 1 });
const DeliveryStreamName = process.argv[3];
setInterval(() => {
  client.send(new DescribeDeliveryStreamCommand({ DeliveryStreamName })).catch(() => {});
}, 125);
// Never outlives a killed run by long.
setTimeout(() => process.exit(0), 15 * 60_000);
