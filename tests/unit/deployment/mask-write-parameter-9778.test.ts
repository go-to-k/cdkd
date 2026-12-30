import { expect, it } from 'vite-plus/test';
import { holdsMask } from './_mask-write-scenario-9778.js';
import { describeMaskWrites } from './_mask-write-cases-9778.js';

describeMaskWrites('parameter', ['NoEcho parameter']);

it.each(['db://***@host', 'ZGI6Ly9hcHA6KioqQGhvc3Q=', 'echo ZGI6Ly9hcHA6KioqQGhvc3Q= | base64 -d'])(
  'the check of saved texts sees the mask in %s',
  (text) => {
    expect(holdsMask(text)).toBe(true);
  }
);
