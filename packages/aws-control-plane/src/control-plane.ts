import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import {
  constantTimeEqual,
  isValidProjectId,
  type ActivityResponse,
  type ProjectConfigInput,
  type StatusResponse,
  type StopResponse,
  type WakeResponse,
} from '@cloud-wake-plane/shared';
import { getDefaultDeps, type ControlPlaneDeps } from './aws-clients.js';

function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function getHeader(
  headers: Record<string, string | undefined> | undefined,
  target: string,
): string {
  if (!headers) return '';
  const lower = target.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && val) return val;
  }
  return '';
}

function validateProjectPayload(
  projectId: string,
  raw: unknown,
): { ok: true; value: ProjectConfigInput } | { ok: false; error: string } {
  if (!isValidProjectId(projectId)) {
    return { ok: false, error: 'Invalid projectId (lowercase alphanumeric and hyphens, 2-49 chars)' };
  }
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  const displayName = typeof obj.displayName === 'string' ? obj.displayName.trim() : '';
  const awsRegion = typeof obj.awsRegion === 'string' ? obj.awsRegion.trim() : '';
  const instanceId = typeof obj.instanceId === 'string' ? obj.instanceId.trim() : '';
  const hosts = Array.isArray(obj.hosts)
    ? obj.hosts.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
    : [];
  const idleTimeoutMinutes =
    typeof obj.idleTimeoutMinutes === 'number' && obj.idleTimeoutMinutes >= 1
      ? Math.floor(obj.idleTimeoutMinutes)
      : 0;
  const bootGraceMinutes =
    typeof obj.bootGraceMinutes === 'number' && obj.bootGraceMinutes >= 0
      ? Math.floor(obj.bootGraceMinutes)
      : 5;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true;
  const preStopSsmCommand =
    typeof obj.preStopSsmCommand === 'string' && obj.preStopSsmCommand.trim().length > 0
      ? obj.preStopSsmCommand.trim()
      : undefined;

  if (!displayName) return { ok: false, error: 'displayName is required' };
  if (!/^[a-z]{2}-[a-z-]+-\d+$/.test(awsRegion)) {
    return { ok: false, error: 'Invalid awsRegion format' };
  }
  if (!/^i-[0-9a-f]{8,17}$/.test(instanceId)) {
    return { ok: false, error: 'Invalid EC2 instanceId format' };
  }
  if (hosts.length === 0) return { ok: false, error: 'At least one host is required' };
  if (idleTimeoutMinutes < 5) {
    return { ok: false, error: 'idleTimeoutMinutes must be at least 5' };
  }

  return {
    ok: true,
    value: {
      projectId,
      displayName,
      hosts,
      awsRegion,
      instanceId,
      idleTimeoutMinutes,
      bootGraceMinutes,
      enabled,
      preStopSsmCommand,
    },
  };
}

/**
 * Creates the HTTP Lambda Function URL handler with injectable AWS dependencies.
 */
export function createControlPlaneHandler(depsFactory: () => ControlPlaneDeps = getDefaultDeps) {
  return async (
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const method = event.requestContext?.http?.method?.toUpperCase() ?? 'GET';
    const path = event.rawPath || '/';

    if (method === 'GET' && path === '/health') {
      return json(200, { ok: true });
    }

    const deps = depsFactory();
    const expectedSecret = deps.getSecret();
    const providedToken = getHeader(event.headers, 'x-wake-token');
    if (!expectedSecret || !providedToken || !constantTimeEqual(providedToken, expectedSecret)) {
      return json(401, { error: 'Unauthorized' });
    }

    if (method === 'GET' && path === '/projects') {
      const projects = await deps.repo.listProjects();
      return json(200, { projects });
    }

    const putMatch = /^\/projects\/([^/]+)$/.exec(path);
    if (method === 'PUT' && putMatch) {
      const projectId = decodeURIComponent(putMatch[1]!);
      let parsedBody: unknown;
      try {
        parsedBody = event.body ? JSON.parse(event.body) : null;
      } catch {
        return json(400, { error: 'Invalid JSON body' });
      }
      const validated = validateProjectPayload(projectId, parsedBody);
      if (!validated.ok) {
        return json(400, { error: validated.error });
      }
      const record = await deps.repo.upsertProject(validated.value, deps.now());
      return json(200, { project: record });
    }

    const actionMatch = /^\/projects\/([^/]+)\/(status|wake|activity|stop)$/.exec(path);
    if (!actionMatch) {
      return json(404, { error: 'Not found' });
    }

    const projectId = decodeURIComponent(actionMatch[1]!);
    const action = actionMatch[2]!;
    const project = await deps.repo.getProject(projectId);
    if (!project) {
      return json(404, { error: `Unknown project: ${projectId}` });
    }

    const now = deps.now();

    if (method === 'GET' && action === 'status') {
      const ec2State = await deps.ec2.describeInstanceState(project.awsRegion, project.instanceId);
      const body: StatusResponse = {
        projectId: project.projectId,
        displayName: project.displayName,
        enabled: project.enabled,
        awsRegion: project.awsRegion,
        instanceId: project.instanceId,
        ec2State,
        desiredState: project.desiredState,
        lastActivityAt: project.lastActivityAt,
        lastWakeAt: project.lastWakeAt,
        lastStoppedAt: project.lastStoppedAt,
        pendingStopCommandId: project.pendingStopCommandId,
      };
      return json(200, body);
    }

    if (method === 'POST' && action === 'activity') {
      await deps.repo.touchActivity(project.projectId, now, 'running');
      const body: ActivityResponse = { projectId: project.projectId, lastActivityAt: now };
      return json(200, body);
    }

    if (method === 'POST' && action === 'wake') {
      if (!project.enabled) {
        return json(403, { error: `Project ${project.projectId} is disabled` });
      }
      const ec2State = await deps.ec2.describeInstanceState(project.awsRegion, project.instanceId);

      if (ec2State === 'running') {
        await deps.repo.touchActivity(project.projectId, now, 'running');
        const body: WakeResponse = {
          projectId: project.projectId,
          displayName: project.displayName,
          ec2State,
          action: 'already_running',
          retryAfterSeconds: 2,
          lastActivityAt: now,
        };
        return json(200, body);
      }

      if (ec2State === 'pending') {
        await deps.repo.updateLifecycle(
          project.projectId,
          { desiredState: 'starting', lastActivityAt: now, clearPendingStop: true },
          now,
        );
        const body: WakeResponse = {
          projectId: project.projectId,
          displayName: project.displayName,
          ec2State,
          action: 'already_starting',
          retryAfterSeconds: 10,
          lastActivityAt: now,
        };
        return json(202, body);
      }

      if (ec2State === 'stopping') {
        const body: WakeResponse = {
          projectId: project.projectId,
          displayName: project.displayName,
          ec2State,
          action: 'waiting_for_stop',
          retryAfterSeconds: 15,
          lastActivityAt: project.lastActivityAt,
        };
        return json(202, body);
      }

      if (ec2State === 'stopped') {
        await deps.ec2.startInstance(project.awsRegion, project.instanceId);
        await deps.repo.updateLifecycle(
          project.projectId,
          {
            desiredState: 'starting',
            lastWakeAt: now,
            lastActivityAt: now,
            clearPendingStop: true,
          },
          now,
        );
        const body: WakeResponse = {
          projectId: project.projectId,
          displayName: project.displayName,
          ec2State: 'pending',
          action: 'started',
          retryAfterSeconds: 20,
          lastActivityAt: now,
        };
        return json(202, body);
      }

      return json(409, { error: `EC2 instance ${project.instanceId} is in state '${ec2State}'` });
    }

    if (method === 'POST' && action === 'stop') {
      const ec2State = await deps.ec2.describeInstanceState(project.awsRegion, project.instanceId);
      if (ec2State === 'stopped' || ec2State === 'stopping') {
        const body: StopResponse = {
          projectId: project.projectId,
          ec2State,
          action: 'already_stopped',
        };
        return json(200, body);
      }

      if (project.preStopSsmCommand) {
        if (project.pendingStopCommandId) {
          const body: StopResponse = {
            projectId: project.projectId,
            ec2State,
            action: 'pre_stop_pending',
            commandId: project.pendingStopCommandId,
          };
          return json(202, body);
        }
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
        const body: StopResponse = {
          projectId: project.projectId,
          ec2State,
          action: 'pre_stop_dispatched',
          commandId,
        };
        return json(202, body);
      }

      await deps.ec2.stopInstance(project.awsRegion, project.instanceId);
      await deps.repo.updateLifecycle(
        project.projectId,
        { desiredState: 'stopping', lastStoppedAt: now, clearPendingStop: true },
        now,
      );
      const body: StopResponse = {
        projectId: project.projectId,
        ec2State: 'stopping',
        action: 'stopping',
      };
      return json(202, body);
    }

    return json(405, { error: `Method ${method} not allowed for ${path}` });
  };
}

export const handler = createControlPlaneHandler();
