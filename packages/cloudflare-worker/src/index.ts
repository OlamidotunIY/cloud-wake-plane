import {
  normalizeHostname,
  type WakeResponse,
} from '@cloud-wake-plane/shared';
import { renderWakingHtml } from './html.js';

export interface HostRouteEntry {
  projectId: string;
  displayName?: string;
  ignoreActivityPaths?: string[];
}

export interface WorkerEnv {
  CONTROL_PLANE_URL: string;
  CONTROL_PLANE_SECRET: string;
  HOST_MAP_JSON: string;
  ACTIVITY_THROTTLE_SECONDS?: string;
}

const DEFAULT_IGNORE_PATHS = ['/health', '/v1/health', '/metrics', '/favicon.ico'];
const DEFAULT_THROTTLE_SECONDS = 60;
const lastActivityPingByProject = new Map<string, number>();

function parseHostMap(raw: string | undefined): Record<string, HostRouteEntry> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, HostRouteEntry>;
    const normalized: Record<string, HostRouteEntry> = {};
    for (const [host, entry] of Object.entries(parsed)) {
      if (entry && typeof entry.projectId === 'string') {
        normalized[normalizeHostname(host)] = entry;
      }
    }
    return normalized;
  } catch {
    return {};
  }
}

function shouldIgnoreActivity(pathname: string, customIgnores?: string[]): boolean {
  const allIgnores = customIgnores
    ? [...DEFAULT_IGNORE_PATHS, ...customIgnores]
    : DEFAULT_IGNORE_PATHS;
  return allIgnores.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function wantsHtml(request: Request): boolean {
  const accept = request.headers.get('accept') ?? '';
  const hasAuth = request.headers.has('authorization');
  const isUpgrade = (request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket';
  if (hasAuth || isUpgrade) return false;
  return accept.includes('text/html') && !accept.includes('application/json');
}

async function callControlPlane<T>(
  env: WorkerEnv,
  path: string,
  method: 'GET' | 'POST',
  fetchImpl: typeof fetch,
): Promise<T | null> {
  const baseUrl = env.CONTROL_PLANE_URL.replace(/\/+$/, '');
  const res = await fetchImpl(`${baseUrl}${path}`, {
    method,
    headers: {
      'x-wake-token': env.CONTROL_PLANE_SECRET,
      'content-type': 'application/json',
    },
  });
  if (!res.ok) {
    return null;
  }
  return (await res.json()) as T;
}

function isTunnelUnavailableStatus(status: number): boolean {
  // 530 = Cloudflare Tunnel offline (Error 1033); 502 = origin not listening yet during boot.
  return status === 530 || status === 502;
}

export function createWorkerHandler(fetchImpl: typeof fetch = fetch) {
  return {
    async fetch(
      request: Request,
      env: WorkerEnv,
      ctx: Pick<ExecutionContext, 'waitUntil'>,
    ): Promise<Response> {
      const url = new URL(request.url);
      const host = normalizeHostname(request.headers.get('host') ?? url.hostname);
      const hostMap = parseHostMap(env.HOST_MAP_JSON);
      const route = hostMap[host];

      if (!route) {
        return fetchImpl(request);
      }

      const displayName = route.displayName ?? route.projectId;
      let originResponse: Response | null = null;
      let originFailed = false;

      try {
        originResponse = await fetchImpl(request);
      } catch {
        originFailed = true;
      }

      if (originResponse && !isTunnelUnavailableStatus(originResponse.status)) {
        if (!shouldIgnoreActivity(url.pathname, route.ignoreActivityPaths)) {
          const throttleMs =
            (Number(env.ACTIVITY_THROTTLE_SECONDS) || DEFAULT_THROTTLE_SECONDS) * 1000;
          const now = Date.now();
          const lastPing = lastActivityPingByProject.get(route.projectId) ?? 0;

          if (now - lastPing >= throttleMs) {
            lastActivityPingByProject.set(route.projectId, now);
            ctx.waitUntil(
              callControlPlane(
                env,
                `/projects/${encodeURIComponent(route.projectId)}/activity`,
                'POST',
                fetchImpl,
              ).catch(() => {
                // Best-effort activity tracking should never fail user requests.
              }),
            );
          }
        }
        return originResponse;
      }

      // Origin/tunnel is offline (or failed to connect): trigger EC2 wake on AWS Control Plane.
      const wakeResult = await callControlPlane<WakeResponse>(
        env,
        `/projects/${encodeURIComponent(route.projectId)}/wake`,
        'POST',
        fetchImpl,
      ).catch(() => null);

      const retryAfterSeconds = wakeResult?.retryAfterSeconds ?? (originFailed ? 15 : 10);
      const ec2State = wakeResult?.ec2State ?? 'starting';

      if (wantsHtml(request)) {
        return new Response(
          renderWakingHtml({ displayName, retryAfterSeconds, ec2State }),
          {
            status: 503,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'retry-after': String(retryAfterSeconds),
              'cache-control': 'no-store',
            },
          },
        );
      }

      return new Response(
        JSON.stringify({
          status: 'waking',
          project: route.projectId,
          displayName,
          ec2State,
          retryAfterSeconds,
          message: `${displayName} server is waking up. Please retry in ${retryAfterSeconds}s.`,
        }),
        {
          status: 503,
          headers: {
            'content-type': 'application/json',
            'retry-after': String(retryAfterSeconds),
            'cache-control': 'no-store',
            'access-control-allow-origin': request.headers.get('origin') ?? '*',
          },
        },
      );
    },
  };
}

export function resetThrottleCacheForTests(): void {
  lastActivityPingByProject.clear();
}

export default createWorkerHandler();
