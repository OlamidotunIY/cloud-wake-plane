#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { WakeControlPlaneStack } from '../lib/wake-control-plane-stack.js';

const app = new cdk.App();

new WakeControlPlaneStack(app, 'CloudWakeControlPlaneStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'eu-north-1',
  },
});
