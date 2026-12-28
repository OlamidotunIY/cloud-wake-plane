import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkerHandler,
  resetThrottleCacheForTests,
  type WorkerEnv,
} from '../index.js';

const env: WorkerEnv = {
  CONTROL_PLANE_URL: 'https://cp.example.lambda-url.eu-north-1.on.aws',
  CONTROL_PLANE_SECRET: 'super-secret-token-value',
  HOST_MAP_JSON: JSON.stringify({
    'api.eduvia.name.ng': { projectId: 'eduvia', displayName: 'Eduvia' },
    'api.errandy.com': { projectId: 'errandy', displayName: 'Errandy' },
  }),
  ACTIVITY_THROTTLE_SECONDS: '60',
};

describe('cloudflare-worker wake gate', () => {
  beforeEach(() => {
    resetThrottleCacheForTests();
  });

  it('passes through healthy origin responses and records activity asynchronously', async () => {
    const waitUntilPromises: Promise<unknown>[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/projects/eduvia/activity')) {
        return new Response(JSON.stringify({ projectId: 'eduvia', lastActivityAt: 123 }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const worker = createWorkerHandler(fetchMock as unknown as typeof fetch);
    const res = await worker.fetch(
      new Request('https://api.eduvia.name.ng/v1/lessons', {
        headers: { host: 'api.eduvia.name.ng', accept: 'application/json' },
      }),
      env,
      { waitUntil: (p) => waitUntilPromises.push(p) },
    );

    expect(res.status).toBe(200);
    await Promise.all(waitUntilPromises);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://cp.example.lambda-url.eu-north-1.on.aws/projects/eduvia/activity',
    );
  });

  it('wakes EC2 and returns 503 JSON when tunnel returns 530 to API client', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/projects/eduvia/wake')) {
        return new Response(
          JSON.stringify({
            projectId: 'eduvia',
            displayName: 'Eduvia',
            ec2State: 'pending',
            action: 'started',
            retryAfterSeconds: 20,
            lastActivityAt: 123,
          }),
          { status: 202 },
        );
      }
      return new Response('Tunnel unavailable', { status: 530 });
    });

    const worker = createWorkerHandler(fetchMock as unknown as typeof fetch);
    const res = await worker.fetch(
      new Request('https://api.eduvia.name.ng/auth/login', {
        headers: { host: 'api.eduvia.name.ng', accept: 'application/json' },
      }),
      env,
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('20');
    expect(await res.json()).toMatchObject({
      status: 'waking',
      project: 'eduvia',
      ec2State: 'pending',
      retryAfterSeconds: 20,
    });
  });

  it('returns auto-refreshing HTML splash page for browser requests while waking', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/projects/errandy/wake')) {
        return new Response(
          JSON.stringify({
            projectId: 'errandy',
            displayName: 'Errandy',
            ec2State: 'pending',
            action: 'started',
            retryAfterSeconds: 18,
            lastActivityAt: 123,
          }),
          { status: 202 },
        );
      }
      return new Response('Bad gateway', { status: 502 });
    });

    const worker = createWorkerHandler(fetchMock as unknown as typeof fetch);
    const res = await worker.fetch(
      new Request('https://api.errandy.com/', {
        headers: { host: 'api.errandy.com', accept: 'text/html,application/xhtml+xml' },
      }),
      env,
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('Waking up Errandy');
  });
});
