# cloud-wake-plane

Shared **AWS CDK** control plane + **Cloudflare Worker** wake gate for **Eduvia**, **Errandy**, and **Atlashub**.

- **Zero idle EC2 billing:** EventBridge checks project activity every 5 minutes and safely shuts down idle EC2 instances (running an optional SSM pre-stop command first, such as Eduvia's verified MySQL → S3 backup).
- **Always reachable for testers:** When a stopped instance receives traffic through Cloudflare, the Cloudflare Worker detects the offline tunnel (`530`/`502`), triggers `ec2:StartInstances` via the Control Plane Lambda, and returns `503` (`Retry-After`) JSON for mobile/API clients or an auto-refreshing HTML wake page for browsers.
- **Zero Public IPv4 cost via Cloudflare Tunnel (`cloudflared`):** Each EC2 instance opens an outbound Cloudflare Tunnel, avoiding AWS's `$3.65/mo` IPv4 fee and DNS propagation lag.

---

## Structure

- `packages/shared` — Shared TypeScript types and constant-time auth/host helpers.
- `packages/aws-control-plane` — AWS CDK stack (`CloudWakeControlPlaneStack`):
  - DynamoDB table `cloud-wake-plane-projects`
  - `cloud-wake-plane-api` Lambda + Function URL (`GET /health`, `GET /projects`, `PUT /projects/:id`, `GET /projects/:id/status`, `POST /projects/:id/wake`, `POST /projects/:id/activity`, `POST /projects/:id/stop`)
  - `cloud-wake-plane-idle-reaper` Lambda (EventBridge every 5 min)
- `packages/cloudflare-worker` — Cloudflare Worker (`cloud-wake-gate`) routing by hostname (`HOST_MAP_JSON`).
- `config/projects.example.json` — Registry template for `eduvia`, `errandy`, and `atlashub`.

---

## 1. Local Install & Test

```powershell
pnpm install
pnpm typecheck
pnpm test
pnpm cdk:synth
```

---

## 2. Deploy AWS Control Plane (CDK)

1. Bootstrap CDK once in your control-plane region (e.g. `eu-north-1`):
   ```powershell
   pnpm --filter @cloud-wake-plane/aws-control-plane exec cdk bootstrap
   ```
2. Generate a strong shared secret (min 16 chars) and deploy:
   ```powershell
   pnpm --filter @cloud-wake-plane/aws-control-plane build
   pnpm --filter @cloud-wake-plane/aws-control-plane exec cdk deploy --parameters ControlPlaneSecret="<YOUR_SECRET>"
   ```
   Save the `ControlPlaneUrl` output (Lambda Function URL).

---

## 3. Register Projects (`eduvia`, `errandy`, `atlashub`)

1. Copy `config/projects.example.json` to `config/projects.json` and fill in your real instance IDs / hostnames (`enabled: true` once each app has an EC2 instance + SSM agent + `cloudflared`).
2. Sync to DynamoDB:
   ```powershell
   $env:CONTROL_PLANE_URL = "https://<ControlPlaneUrl>"
   $env:CONTROL_PLANE_SECRET = "<YOUR_SECRET>"
   node packages/aws-control-plane/scripts/sync-projects.mjs config/projects.json
   ```

---

## 4. Wire Cloudflare Tunnel + Worker

1. On each EC2 instance (Ubuntu):
   - Ensure `amazon-ssm-agent` is running (`sudo systemctl enable --now snap.amazon-ssm-agent.amazon-ssm-agent` or `amazon-ssm-agent`) so `preStopSsmCommand` works.
   - Install `cloudflared` and point your Cloudflare Tunnel ingress for `api.<project>` to the local ingress (e.g. `https://localhost:443` with `noTLSVerify: true`, or `http://localhost:80`).
   - Disable or remove legacy uptime-only shutdown timers (like `eduvia-auto-shutdown.timer`) once the Idle Reaper manages stops.
2. In `packages/cloudflare-worker`:
   ```powershell
   Copy-Item packages/cloudflare-worker/wrangler.toml.example packages/cloudflare-worker/wrangler.toml
   ```
   Update `CONTROL_PLANE_URL`, `HOST_MAP_JSON`, and `routes` in `wrangler.toml`, then set the secret and deploy:
   ```powershell
   pnpm --filter @cloud-wake-plane/cloudflare-worker exec wrangler secret put CONTROL_PLANE_SECRET
   pnpm worker:deploy
   ```

---

## 5. Mobile Client Retry Pattern (`eduvia-mobile`)

When `POST` / `GET` receives HTTP `503` with JSON `{ "status": "waking", "retryAfterSeconds": ... }`, show a *"Starting test server..."* status banner in your Flutter `dio` interceptor and retry after `retryAfterSeconds` (e.g. 5–10s) until the server responds.
