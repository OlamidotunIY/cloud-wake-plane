import { describe, expect, it } from 'vitest';
import type { ProjectRecord } from '@cloud-wake-plane/shared';
import type { ControlPlaneDeps, Ec2Port, ProjectRepositoryPort, SsmPort } from '../aws-clients.js';
import { createIdleReaperHandler } from '../idle-reaper.js';

function makeHarness(
  project: ProjectRecord,
  ec2State: string,
  ssmStatus: 'InProgress' | 'Success' | 'Failed' = 'Success',
) {
  const store = new Map<string, ProjectRecord>([[project.projectId, { ...project }]]);
  const stopped: string[] = [];
  const sentCommands: string[] = [];
  let now = 1_700_000_000_000;

  const repo: ProjectRepositoryPort = {
    async getProject(id) {
      return store.get(id) ?? null;
    },
    async listProjects() {
      return [...store.values()];
    },
    async upsertProject() {
      throw new Error('not used');
    },
    async touchActivity() {
      throw new Error('not used');
    },
    async updateLifecycle(id, fields, ts) {
      const rec = store.get(id)!;
      rec.desiredState = fields.desiredState;
      rec.updatedAt = ts;
      if (fields.lastStoppedAt !== undefined) rec.lastStoppedAt = fields.lastStoppedAt;
      if (fields.pendingStopCommandId !== undefined) {
        rec.pendingStopCommandId = fields.pendingStopCommandId;
      }
      if (fields.pendingStopStartedAt !== undefined) {
        rec.pendingStopStartedAt = fields.pendingStopStartedAt;
      }
      if (fields.clearPendingStop) {
        delete rec.pendingStopCommandId;
        delete rec.pendingStopStartedAt;
      }
    },
  };

  const ec2: Ec2Port = {
    async describeInstanceState() {
      return ec2State;
    },
    async startInstance() {},
    async stopInstance(_region, id) {
      stopped.push(id);
    },
  };

  const ssm: SsmPort = {
    async sendShellCommand(_region, _id, cmd) {
      sentCommands.push(cmd);
      return 'cmd-999';
    },
    async getCommandStatus() {
      return ssmStatus;
    },
  };

  const deps: ControlPlaneDeps = {
    repo,
    ec2,
    ssm,
    now: () => now,
    getSecret: () => '',
  };

  return { deps, store, stopped, sentCommands, setNow: (v: number) => (now = v) };
}

describe('idle-reaper handler', () => {
  it('dispatches SSM pre-stop command first and only stops once SSM succeeds', async () => {
    const project: ProjectRecord = {
      projectId: 'eduvia',
      displayName: 'Eduvia',
      hosts: ['api.eduvia.name.ng'],
      awsRegion: 'eu-north-1',
      instanceId: 'i-07d1a81043e561b3d',
      idleTimeoutMinutes: 30,
      bootGraceMinutes: 5,
      enabled: true,
      preStopSsmCommand: 'run-backup.sh',
      desiredState: 'running',
      lastActivityAt: 1_700_000_000_000 - 40 * 60_000,
      updatedAt: 1_700_000_000_000,
    };

    const { deps, store, stopped, sentCommands } = makeHarness(project, 'running', 'Success');
    const handler = createIdleReaperHandler(() => deps);

    // Tick 1: dispatches SSM backup command, does NOT stop EC2 yet.
    const tick1 = await handler();
    expect(tick1.outcomes[0]).toMatchObject({ projectId: 'eduvia', action: 'pre_stop_dispatched' });
    expect(sentCommands).toEqual(['run-backup.sh']);
    expect(stopped).toEqual([]);
    expect(store.get('eduvia')?.pendingStopCommandId).toBe('cmd-999');

    // Tick 2: SSM succeeded -> stops EC2.
    const tick2 = await handler();
    expect(tick2.outcomes[0]).toMatchObject({ projectId: 'eduvia', action: 'stopped' });
    expect(stopped).toEqual(['i-07d1a81043e561b3d']);
    expect(store.get('eduvia')?.pendingStopCommandId).toBeUndefined();
  });

  it('aborts EC2 stop when SSM pre-stop backup fails', async () => {
    const project: ProjectRecord = {
      projectId: 'eduvia',
      displayName: 'Eduvia',
      hosts: ['api.eduvia.name.ng'],
      awsRegion: 'eu-north-1',
      instanceId: 'i-07d1a81043e561b3d',
      idleTimeoutMinutes: 30,
      bootGraceMinutes: 5,
      enabled: true,
      preStopSsmCommand: 'run-backup.sh',
      desiredState: 'stopping',
      pendingStopCommandId: 'cmd-999',
      pendingStopStartedAt: 1_700_000_000_000 - 60_000,
      lastActivityAt: 1_700_000_000_000 - 40 * 60_000,
      updatedAt: 1_700_000_000_000,
    };

    const { deps, store, stopped } = makeHarness(project, 'running', 'Failed');
    const handler = createIdleReaperHandler(() => deps);

    const res = await handler();
    expect(res.outcomes[0]).toMatchObject({
      projectId: 'eduvia',
      action: 'pre_stop_failed_aborted',
    });
    expect(stopped).toEqual([]);
    expect(store.get('eduvia')?.desiredState).toBe('running');
  });

  it('respects bootGraceMinutes after wake even if lastActivityAt is stale', async () => {
    const project: ProjectRecord = {
      projectId: 'atlashub',
      displayName: 'Atlashub',
      hosts: ['api.atlashub.example.com'],
      awsRegion: 'eu-north-1',
      instanceId: 'i-11111111',
      idleTimeoutMinutes: 15,
      bootGraceMinutes: 5,
      enabled: true,
      desiredState: 'starting',
      lastWakeAt: 1_700_000_000_000 - 2 * 60_000,
      lastActivityAt: 1_700_000_000_000 - 60 * 60_000,
      updatedAt: 1_700_000_000_000,
    };

    const { deps, stopped } = makeHarness(project, 'running');
    const handler = createIdleReaperHandler(() => deps);

    const res = await handler();
    expect(res.outcomes[0]).toMatchObject({ projectId: 'atlashub', action: 'boot_grace' });
    expect(stopped).toEqual([]);
  });
});
