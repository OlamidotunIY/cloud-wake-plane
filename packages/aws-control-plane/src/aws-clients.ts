import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DescribeInstancesCommand,
  EC2Client,
  StartInstancesCommand,
  StopInstancesCommand,
} from '@aws-sdk/client-ec2';
import {
  GetCommandInvocationCommand,
  SSMClient,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { ProjectConfigInput, ProjectRecord, WakeLifecycleState } from '@cloud-wake-plane/shared';

export interface Ec2Port {
  describeInstanceState(region: string, instanceId: string): Promise<string>;
  startInstance(region: string, instanceId: string): Promise<void>;
  stopInstance(region: string, instanceId: string): Promise<void>;
}

export interface SsmPort {
  sendShellCommand(region: string, instanceId: string, command: string): Promise<string>;
  getCommandStatus(
    region: string,
    instanceId: string,
    commandId: string,
  ): Promise<'Pending' | 'InProgress' | 'Delayed' | 'Success' | 'Cancelled' | 'TimedOut' | 'Failed' | 'Cancelling'>;
}

export interface ProjectRepositoryPort {
  getProject(projectId: string): Promise<ProjectRecord | null>;
  listProjects(): Promise<ProjectRecord[]>;
  upsertProject(input: ProjectConfigInput, now: number): Promise<ProjectRecord>;
  touchActivity(projectId: string, now: number, stateIfRunning?: WakeLifecycleState): Promise<void>;
  updateLifecycle(
    projectId: string,
    fields: {
      desiredState: WakeLifecycleState;
      lastActivityAt?: number;
      lastWakeAt?: number;
      lastStoppedAt?: number;
      clearPendingStop?: boolean;
      pendingStopCommandId?: string;
      pendingStopStartedAt?: number;
    },
    now: number,
  ): Promise<void>;
}

export interface ControlPlaneDeps {
  repo: ProjectRepositoryPort;
  ec2: Ec2Port;
  ssm: SsmPort;
  now: () => number;
  getSecret: () => string;
}

export class AwsEc2Adapter implements Ec2Port {
  private readonly clients = new Map<string, EC2Client>();

  private client(region: string): EC2Client {
    let client = this.clients.get(region);
    if (!client) {
      client = new EC2Client({ region });
      this.clients.set(region, client);
    }
    return client;
  }

  async describeInstanceState(region: string, instanceId: string): Promise<string> {
    const res = await this.client(region).send(
      new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
    );
    return res.Reservations?.[0]?.Instances?.[0]?.State?.Name ?? 'unknown';
  }

  async startInstance(region: string, instanceId: string): Promise<void> {
    await this.client(region).send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
  }

  async stopInstance(region: string, instanceId: string): Promise<void> {
    await this.client(region).send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
  }
}

export class AwsSsmAdapter implements SsmPort {
  private readonly clients = new Map<string, SSMClient>();

  private client(region: string): SSMClient {
    let client = this.clients.get(region);
    if (!client) {
      client = new SSMClient({ region });
      this.clients.set(region, client);
    }
    return client;
  }

  async sendShellCommand(region: string, instanceId: string, command: string): Promise<string> {
    const res = await this.client(region).send(
      new SendCommandCommand({
        DocumentName: 'AWS-RunShellScript',
        InstanceIds: [instanceId],
        Parameters: { commands: [command] },
        TimeoutSeconds: 180,
      }),
    );
    const commandId = res.Command?.CommandId;
    if (!commandId) {
      throw new Error(`SSM SendCommand did not return CommandId for ${instanceId}`);
    }
    return commandId;
  }

  async getCommandStatus(region: string, instanceId: string, commandId: string) {
    const res = await this.client(region).send(
      new GetCommandInvocationCommand({
        CommandId: commandId,
        InstanceId: instanceId,
      }),
    );
    return res.Status ?? 'InProgress';
  }
}

export class DynamoProjectRepository implements ProjectRepositoryPort {
  private readonly doc: DynamoDBDocumentClient;

  constructor(private readonly tableName: string) {
    this.doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }

  async getProject(projectId: string): Promise<ProjectRecord | null> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { projectId },
      }),
    );
    return (res.Item as ProjectRecord | undefined) ?? null;
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const items: ProjectRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      if (res.Items) {
        items.push(...(res.Items as ProjectRecord[]));
      }
      exclusiveStartKey = res.LastEvaluatedKey;
    } while (exclusiveStartKey);
    return items;
  }

  async upsertProject(input: ProjectConfigInput, now: number): Promise<ProjectRecord> {
    const existing = await this.getProject(input.projectId);
    const record: ProjectRecord = {
      projectId: input.projectId,
      displayName: input.displayName,
      hosts: input.hosts.map((h) => h.trim().toLowerCase()).filter(Boolean),
      awsRegion: input.awsRegion,
      instanceId: input.instanceId,
      idleTimeoutMinutes: input.idleTimeoutMinutes,
      bootGraceMinutes: input.bootGraceMinutes ?? 5,
      enabled: input.enabled,
      ...(input.preStopSsmCommand ? { preStopSsmCommand: input.preStopSsmCommand } : {}),
      desiredState: existing?.desiredState ?? 'unknown',
      lastActivityAt: existing?.lastActivityAt ?? now,
      lastWakeAt: existing?.lastWakeAt,
      lastStoppedAt: existing?.lastStoppedAt,
      pendingStopCommandId: existing?.pendingStopCommandId,
      pendingStopStartedAt: existing?.pendingStopStartedAt,
      updatedAt: now,
    };
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: record,
      }),
    );
    return record;
  }

  async touchActivity(
    projectId: string,
    now: number,
    stateIfRunning?: WakeLifecycleState,
  ): Promise<void> {
    const names: Record<string, string> = {
      '#lastActivityAt': 'lastActivityAt',
      '#updatedAt': 'updatedAt',
    };
    const values: Record<string, unknown> = {
      ':now': now,
    };
    const sets = ['#lastActivityAt = :now', '#updatedAt = :now'];

    if (stateIfRunning) {
      names['#desiredState'] = 'desiredState';
      values[':desiredState'] = stateIfRunning;
      sets.push('#desiredState = :desiredState');
    }

    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { projectId },
        UpdateExpression: `SET ${sets.join(', ')} REMOVE pendingStopCommandId, pendingStopStartedAt`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  }

  async updateLifecycle(
    projectId: string,
    fields: {
      desiredState: WakeLifecycleState;
      lastActivityAt?: number;
      lastWakeAt?: number;
      lastStoppedAt?: number;
      clearPendingStop?: boolean;
      pendingStopCommandId?: string;
      pendingStopStartedAt?: number;
    },
    now: number,
  ): Promise<void> {
    const names: Record<string, string> = {
      '#desiredState': 'desiredState',
      '#updatedAt': 'updatedAt',
    };
    const values: Record<string, unknown> = {
      ':desiredState': fields.desiredState,
      ':now': now,
    };
    const sets = ['#desiredState = :desiredState', '#updatedAt = :now'];
    const removes: string[] = [];

    if (fields.lastActivityAt !== undefined) {
      names['#lastActivityAt'] = 'lastActivityAt';
      values[':lastActivityAt'] = fields.lastActivityAt;
      sets.push('#lastActivityAt = :lastActivityAt');
    }
    if (fields.lastWakeAt !== undefined) {
      names['#lastWakeAt'] = 'lastWakeAt';
      values[':lastWakeAt'] = fields.lastWakeAt;
      sets.push('#lastWakeAt = :lastWakeAt');
    }
    if (fields.lastStoppedAt !== undefined) {
      names['#lastStoppedAt'] = 'lastStoppedAt';
      values[':lastStoppedAt'] = fields.lastStoppedAt;
      sets.push('#lastStoppedAt = :lastStoppedAt');
    }
    if (fields.pendingStopCommandId !== undefined) {
      names['#pendingStopCommandId'] = 'pendingStopCommandId';
      values[':pendingStopCommandId'] = fields.pendingStopCommandId;
      sets.push('#pendingStopCommandId = :pendingStopCommandId');
    }
    if (fields.pendingStopStartedAt !== undefined) {
      names['#pendingStopStartedAt'] = 'pendingStopStartedAt';
      values[':pendingStopStartedAt'] = fields.pendingStopStartedAt;
      sets.push('#pendingStopStartedAt = :pendingStopStartedAt');
    }
    if (fields.clearPendingStop) {
      removes.push('pendingStopCommandId', 'pendingStopStartedAt');
    }

    const updateExpr =
      removes.length > 0
        ? `SET ${sets.join(', ')} REMOVE ${removes.join(', ')}`
        : `SET ${sets.join(', ')}`;

    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { projectId },
        UpdateExpression: updateExpr,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  }
}

let cachedDeps: ControlPlaneDeps | null = null;

export function getDefaultDeps(): ControlPlaneDeps {
  if (cachedDeps) return cachedDeps;
  const tableName = process.env.PROJECTS_TABLE_NAME;
  if (!tableName) {
    throw new Error('PROJECTS_TABLE_NAME environment variable is required');
  }
  cachedDeps = {
    repo: new DynamoProjectRepository(tableName),
    ec2: new AwsEc2Adapter(),
    ssm: new AwsSsmAdapter(),
    now: () => Date.now(),
    getSecret: () => process.env.CONTROL_PLANE_SECRET ?? '',
  };
  return cachedDeps;
}
