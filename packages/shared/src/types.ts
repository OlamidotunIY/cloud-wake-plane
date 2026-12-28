export type WakeLifecycleState =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'unknown';

export interface ProjectConfigInput {
  projectId: string;
  displayName: string;
  hosts: string[];
  awsRegion: string;
  instanceId: string;
  idleTimeoutMinutes: number;
  bootGraceMinutes?: number;
  enabled: boolean;
  preStopSsmCommand?: string;
}

export interface ProjectRecord extends ProjectConfigInput {
  bootGraceMinutes: number;
  desiredState: WakeLifecycleState;
  lastActivityAt: number;
  lastWakeAt?: number;
  lastStoppedAt?: number;
  pendingStopCommandId?: string;
  pendingStopStartedAt?: number;
  updatedAt: number;
}

export interface WakeResponse {
  projectId: string;
  displayName: string;
  ec2State: string;
  action: 'started' | 'already_running' | 'already_starting' | 'waiting_for_stop';
  retryAfterSeconds: number;
  lastActivityAt: number;
}

export interface StatusResponse {
  projectId: string;
  displayName: string;
  enabled: boolean;
  awsRegion: string;
  instanceId: string;
  ec2State: string;
  desiredState: WakeLifecycleState;
  lastActivityAt: number;
  lastWakeAt?: number;
  lastStoppedAt?: number;
  pendingStopCommandId?: string;
}

export interface ActivityResponse {
  projectId: string;
  lastActivityAt: number;
}

export interface StopResponse {
  projectId: string;
  ec2State: string;
  action: 'stopping' | 'already_stopped' | 'pre_stop_dispatched' | 'pre_stop_pending';
  commandId?: string;
}
