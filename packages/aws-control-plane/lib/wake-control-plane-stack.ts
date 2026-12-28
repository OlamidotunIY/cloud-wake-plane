import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveSourceFile(relativeFromPkgRoot: string): string {
  const fromSrc = path.resolve(__dirname, '..', relativeFromPkgRoot);
  if (fs.existsSync(fromSrc)) return fromSrc;
  return path.resolve(__dirname, '../..', relativeFromPkgRoot);
}

export class WakeControlPlaneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const controlPlaneSecret = new cdk.CfnParameter(this, 'ControlPlaneSecret', {
      type: 'String',
      noEcho: true,
      minLength: 16,
      description:
        'Shared secret expected in x-wake-token header from the Cloudflare Worker and sync scripts.',
    });

    const projectsTable = new dynamodb.Table(this, 'ProjectsTable', {
      tableName: 'cloud-wake-plane-projects',
      partitionKey: { name: 'projectId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const ec2AndSsmStatements = [
      new iam.PolicyStatement({
        sid: 'DescribeEc2AndSsmStatus',
        actions: ['ec2:DescribeInstances', 'ssm:DescribeInstanceInformation'],
        resources: ['*'],
      }),
      new iam.PolicyStatement({
        sid: 'StartStopAccountEc2Instances',
        actions: ['ec2:StartInstances', 'ec2:StopInstances'],
        resources: [`arn:${cdk.Aws.PARTITION}:ec2:*:${cdk.Aws.ACCOUNT_ID}:instance/*`],
      }),
      new iam.PolicyStatement({
        sid: 'RunPreStopSsmHook',
        actions: ['ssm:SendCommand', 'ssm:GetCommandInvocation'],
        resources: [
          `arn:${cdk.Aws.PARTITION}:ec2:*:${cdk.Aws.ACCOUNT_ID}:instance/*`,
          `arn:${cdk.Aws.PARTITION}:ssm:*::document/AWS-RunShellScript`,
          `arn:${cdk.Aws.PARTITION}:ssm:*:${cdk.Aws.ACCOUNT_ID}:*`,
        ],
      }),
    ];

    const sharedBundling = {
      format: OutputFormat.CJS,
      target: 'node22',
      minify: true,
      sourceMap: true,
    };

    const controlPlaneFn = new NodejsFunction(this, 'ControlPlaneFunction', {
      functionName: 'cloud-wake-plane-api',
      entry: resolveSourceFile('src/control-plane.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      bundling: sharedBundling,
      environment: {
        PROJECTS_TABLE_NAME: projectsTable.tableName,
        CONTROL_PLANE_SECRET: controlPlaneSecret.valueAsString,
      },
    });

    const idleReaperFn = new NodejsFunction(this, 'IdleReaperFunction', {
      functionName: 'cloud-wake-plane-idle-reaper',
      entry: resolveSourceFile('src/idle-reaper.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      bundling: sharedBundling,
      environment: {
        PROJECTS_TABLE_NAME: projectsTable.tableName,
      },
    });

    projectsTable.grantReadWriteData(controlPlaneFn);
    projectsTable.grantReadWriteData(idleReaperFn);

    for (const stmt of ec2AndSsmStatements) {
      controlPlaneFn.addToRolePolicy(stmt);
      idleReaperFn.addToRolePolicy(stmt);
    }

    const fnUrl = controlPlaneFn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
    });

    new events.Rule(this, 'IdleReaperSchedule', {
      ruleName: 'cloud-wake-plane-idle-reaper-5m',
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new targets.LambdaFunction(idleReaperFn)],
    });

    new cdk.CfnOutput(this, 'ControlPlaneUrl', {
      description: 'Lambda Function URL for Cloudflare Worker CONTROL_PLANE_URL',
      value: fnUrl.url,
    });

    new cdk.CfnOutput(this, 'ProjectsTableName', {
      description: 'DynamoDB table storing Eduvia, Errandy, and Atlashub wake state',
      value: projectsTable.tableName,
    });
  }
}
