import { expect, it } from 'vite-plus/test';
import { isPhysicalNameText } from '../../../src/deployment/intrinsic-resolver/getatt/physical-name-text.js';

const queue = { physicalId: 'orders-alphaalpha', resourceType: 'AWS::SQS::Queue' };
const secrets = new Map([
  ['alphaalpha', '{{resolve:secretsmanager:name}}'],
  ['deltadelta', '{{resolve:secretsmanager:token}}'],
]);

it.each([
  ['the name', 'orders-alphaalpha', true],
  ['an ARN that ends in it', 'arn:aws:sqs:us-east-1:123456789012:orders-alphaalpha', true],
  ['a URL that ends in it', 'https://sqs.example.com/123456789012/orders-alphaalpha', true],
  ['a URL with another secret', 'https://example.com/deltadelta/orders-alphaalpha', false],
  ['the same in another case', 'https://example.com/DeltaDelta/orders-alphaalpha', false],
  ['another resource', 'arn:aws:sqs:us-east-1:123456789012:other-alphaalpha', false],
])('%s: %#', (_case, value, isName) => {
  expect(isPhysicalNameText(value, queue, secrets)).toBe(isName);
});
