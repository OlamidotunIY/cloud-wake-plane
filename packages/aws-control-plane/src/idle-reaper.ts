import type { ProjectRecord } from '@cloud-wake-plane/shared';
import { getDefaultDeps, type ControlPlaneDeps } from './aws-clients.js';

const MAX_PRE_STOP_WAIT_MS = 10 * 60 * 1000;

export interface ReaperOutcome {
  projectId: string;
  action:
    | 'skipped_disabled'
    | 'synced_stopped'
    | 'skipped_transitional'
    | 'boot_grace'
    | 'active'
    | 'pre_stop_dispatched'
    | 'pre_stop_waiting'
    | 'pre_stop_failed_aborted'
    | 'stopped'
    | 'error';
  detail?: string;
}

async function processProject(project: ProjectRecord, deps: ControlPlaneDeps): Promise<ReaperOutcome> {
  if (!project.enabled) {
    return { projectId: project.projectId, action: 'skipped_disabled' };
  }

  const now = deps.now();
  const ec2State = await deps.ec2.describeInstanceState(project.awsRegion, project.instanceId);

  if (ec2State === 'stopped' || ec2State === 'terminated') {
    if (project.desiredState !== 'stopped' || project.pendingStopCommandId) {
      await deps.repo.updateLifecycle(
        project.projectId,
        { desiredState: 'stopped', clearPendingStop: true },
        now,
      );
    }
    return { projectId: project.projectId, action: 'synced_stopped' };
  }

  if (ec2State === 'pending' || ec2State === 'stopping') {
    return { projectId: project.projectId, action: 'skipped_transitional', detail: ec2State };
  }

  if (ec2State !== 'running') {
    return { projectId: project.projectId, action: 'skipped_transitional', detail: ec2State };
  }

  // Handle an in-flight SSM pre-stop command (e.g. Eduvia verified MySQL -> S3 backup).
  if (project.pendingStopCommandId) {
    const status = await deps.ssm.getCommandStatus(
      project.awsRegion,
      project.instanceId,
      project.pendingStopCommandId,
    );

    if (status === 'Success') {
      await deps.ec2.stopInstance(project.awsRegion, project.instanceId);
      await deps.repo.updateLifecycle(
        project.projectId,
        { desiredState: 'stopping', lastStoppedAt: now, clearPendingStop: true },
        now,
      );
      return { projectId: project.projectId, action: 'stopped', detail: 'pre-stop verified' };
    }

    if (status === 'Pending' || status === 'InProgress' || status === 'Delayed') {
      const elapsed = now - (project.pendingStopStartedAt ?? now);
      if (elapsed <= MAX_PRE_STOP_WAIT_MS) {
        return { projectId: project.projectId, action: 'pre_stop_waiting', detail: status };
      }
      // Clear stale command so future ticks can retry cleanly without dropping data.
      await deps.repo.updateLifecycle(
        project.projectId,
        { desiredState: 'running', clearPendingStop: true },
        now,
      );
      return {
        projectId: project.projectId,
        action: 'pre_stop_failed_aborted',
        detail: 'pre-stop command exceeded 10m timeout',
      };
    }

    // Abort EC2 stop on Failed/Cancelled/TimedOut to protect stateful data.
    await deps.repo.updateLifecycle(
      project.projectId,
      { desiredState: 'running', clearPendingStop: true },
      now,
    );
    return {
      projectId: project.projectId,
      action: 'pre_stop_failed_aborted',
      detail: `SSM status ${status}`,
    };
  }

  // Never shut down during boot grace window after a wake.
  const bootGraceMs = (project.bootGraceMinutes ?? 5) * 60_000;
  if (project.lastWakeAt && now - project.lastWakeAt < bootGraceMs) {
    return { projectId: project.projectId, action: 'boot_grace' };
  }

  const idleMs = project.idleTimeoutMinutes * 60_000;
  if (now - project.lastActivityAt < idleMs) {
    if (project.desiredState !== 'running') {
      await deps.repo.updateLifecycle(project.projectId, { desiredState: 'running' }, now);
    }
    return { projectId: project.projectId, action: 'active' };
  }

  if (project.preStopSsmCommand) {
    const commandId = await deps.ssm.sendShellCommand(
      project.awsRegion,
      project.instanceId,
      project.preStopSsmCommand,
    );
    await deps.repo.updateLifecycle(
      project.projectId,
      {
        desiredState: 'stopping',
        pendingStopCommandId: commandId,
        pendingStopStartedAt: now,
      },
      now,
    );
    return { projectId: project.projectId, action: 'pre_stop_dispatched', detail: commandId };
  }

  await deps.ec2.stopInstance(project.awsRegion, project.instanceId);
  await deps.repo.updateLifecycle(
    project.projectId,
    { desiredState: 'stopping', lastStoppedAt: now, clearPendingStop: true },
    now,
  );
  return { projectId: project.projectId, action: 'stopped' };
}

/**
 * Creates the scheduled EventBridge handler that safely stops idle project instances.
 */
export function createIdleReaperHandler(depsFactory: () => ControlPlaneDeps = getDefaultDeps) {
  return async (): Promise<{ outcomes: ReaperOutcome[] }> => {
    const deps = depsFactory();
    const projects = await deps.repo.listProjects();
    const outcomes: ReaperOutcome[] = [];

    for (const project of projects) {
      try {
        outcomes.push(await processProject(project, deps));
      } catch (err) {
        console.error(`Idle reaper error for ${project.projectId}:`, err);
        outcomes.push({
          projectId: project.projectId,
          action: 'error',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { outcomes };
  };
}

export const handler = createIdleReaperHandler();
