import { describe, expect, it } from 'vitest';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import type { ProjectConfigInput, ProjectRecord } from '@cloud-wake-plane/shared';
import type { ControlPlaneDeps, Ec2Port, ProjectRepositoryPort, SsmPort } from '../aws-clients.js';
import { createControlPlaneHandler } from '../control-plane.js';

function makeEvent(overrides: Partial<APIGatewayProxyEventV2> & { method?: string; path?: string }): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: overrides.path ?? '/',
    rawQueryString: '',
    headers: overrides.headers ?? {},
    isBase64Encoded: false,
    requestContext: {
      accountId: '123',
      apiId: 'api',
      domainName: 'example.lambda-url.eu-north-1.on.aws',
      domainPrefix: 'example',
      http: {
        method: overrides.method ?? 'GET',
        path: overrides.path ?? '/',
        protocol: 'HTTP/1.1',
        sourceIp: '1.2.3.4',
        userAgent: 'vitest',
      },
      requestId: 'req-1',
      routeKey: '$default',
      stage: '$default',
      time: '',
      timeEpoch: 0,
    },
    body: overrides.body,
  };
}

function createFakeDeps(initialProjects: ProjectRecord[] = []) {
  const store = new Map<string, ProjectRecord>(initialProjects.map((p) => [p.projectId, { ...p }]));
  const ec2States = new Map<string, string>();
  const started: string[] = [];
  const stopped: string[] = [];
  const ssmCommands: string[] = [];
  let currentNow = 1_700_000_000_000;

  const repo: ProjectRepositoryPort = {
    async getProject(id) {
      return store.get(id) ?? null;
    },
    async listProjects() {
      return [...store.values()];
    },
    async upsertProject(input: ProjectConfigInput, now: number) {
      const existing = store.get(input.projectId);
      const rec: ProjectRecord = {
        ...input,
        bootGraceMinutes: input.bootGraceMinutes ?? 5,
        desiredState: existing?.desiredState ?? 'unknown',
        lastActivityAt: existing?.lastActivityAt ?? now,
        updatedAt: now,
      };
      store.set(input.projectId, rec);
      return rec;
    },
    async touchActivity(id, now, stateIfRunning) {
      const p = store.get(id);
      if (p) {
        p.lastActivityAt = now;
        p.updatedAt = now;
        if (stateIfRunning) p.desiredState = stateIfRunning;
        delete p.pendingStopCommandId;
      }
    },
    async updateLifecycle(id, fields, now) {
      const p = store.get(id);
      if (p) {
        p.desiredState = fields.desiredState;
        p.updatedAt = now;
        if (fields.lastActivityAt !== undefined) p.lastActivityAt = fields.lastActivityAt;
        if (fields.lastWakeAt !== undefined) p.lastWakeAt = fields.lastWakeAt;
        if (fields.lastStoppedAt !== undefined) p.lastStoppedAt = fields.lastStoppedAt;
        if (fields.pendingStopCommandId !== undefined) {
          p.pendingStopCommandId = fields.pendingStopCommandId;
        }
        if (fields.clearPendingStop) delete p.pendingStopCommandId;
      }
    },
  };

  const ec2: Ec2Port = {
    async describeInstanceState(_region, instanceId) {
      return ec2States.get(instanceId) ?? 'stopped';
    },
    async startInstance(_region, instanceId) {
      started.push(instanceId);
      ec2States.set(instanceId, 'pending');
    },
    async stopInstance(_region, instanceId) {
      stopped.push(instanceId);
      ec2States.set(instanceId, 'stopping');
    },
  };

  const ssm: SsmPort = {
    async sendShellCommand(_region, _instanceId, cmd) {
      ssmCommands.push(cmd);
      return 'cmd-123';
    },
    async getCommandStatus() {
      return 'Success';
    },
  };

  const deps: ControlPlaneDeps = {
    repo,
    ec2,
    ssm,
    now: () => currentNow,
    getSecret: () => 'super-secret-token-value',
  };

  return { deps, store, ec2States, started, stopped, ssmCommands, setNow: (v: number) => (currentNow = v) };
}

describe('control-plane handler', () => {
  it('allows unauthenticated /health and rejects unauthorized /projects requests', async () => {
    const { deps } = createFakeDeps();
    const handler = createControlPlaneHandler(() => deps);

    const health = await handler(makeEvent({ method: 'GET', path: '/health' }));
    expect(health.statusCode).toBe(200);

    const unauth = await handler(makeEvent({ method: 'GET', path: '/projects' }));
    expect(unauth.statusCode).toBe(401);
  });

  it('starts a stopped EC2 instance on POST /projects/:id/wake and records timestamps', async () => {
    const { deps, store, ec2States, started } = createFakeDeps([
      {
        projectId: 'eduvia',
        displayName: 'Eduvia',
        hosts: ['api.eduvia.name.ng'],
        awsRegion: 'eu-north-1',
        instanceId: 'i-07d1a81043e561b3d',
        idleTimeoutMinutes: 30,
        bootGraceMinutes: 5,
        enabled: true,
        desiredState: 'stopped',
        lastActivityAt: 1000,
        updatedAt: 1000,
      },
    ]);
    ec2States.set('i-07d1a81043e561b3d', 'stopped');

    const handler = createControlPlaneHandler(() => deps);
    const res = await handler(
      makeEvent({
        method: 'POST',
        path: '/projects/eduvia/wake',
        headers: { 'x-wake-token': 'super-secret-token-value' },
      }),
    );

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body!)).toMatchObject({
      projectId: 'eduvia',
      action: 'started',
      ec2State: 'pending',
    });
    expect(started).toEqual(['i-07d1a81043e561b3d']);
    expect(store.get('eduvia')?.desiredState).toBe('starting');
    expect(store.get('eduvia')?.lastWakeAt).toBe(1_700_000_000_000);
  });

  it('registers a new project via PUT /projects/:id', async () => {
    const { deps, store } = createFakeDeps();
    const handler = createControlPlaneHandler(() => deps);

    const res = await handler(
      makeEvent({
        method: 'PUT',
        path: '/projects/errandy',
        headers: { 'x-wake-token': 'super-secret-token-value' },
        body: JSON.stringify({
          displayName: 'Errandy',
          hosts: ['api.errandy.example.com'],
          awsRegion: 'eu-north-1',
          instanceId: 'i-0123456789abcdef0',
          idleTimeoutMinutes: 25,
          enabled: true,
        }),
      }),
    );

    expect(res.statusCode).toBe(200);
    expect(store.get('errandy')?.instanceId).toBe('i-0123456789abcdef0');
  });
});
