#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { MacroIncludeAssetStack } from '../lib/macro-include-asset-stack.ts';

const app = new cdk.App();

// No env: the asset location then holds AWS::AccountId and AWS::Region.
new MacroIncludeAssetStack(app, 'CdkdMacroIncludeAsset');
