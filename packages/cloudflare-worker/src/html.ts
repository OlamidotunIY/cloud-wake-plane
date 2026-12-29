export function renderWakingHtml(params: {
  displayName: string;
  retryAfterSeconds: number;
  ec2State: string;
}): string {
  const safeName = params.displayName
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const retrySec = Math.max(4, params.retryAfterSeconds);
  const retryMs = retrySec * 1000;
  const serverBooted = params.ec2State === 'running';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="${retrySec}" />
  <title>Waking up ${safeName}…</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f1f3f2;
      --fg: #0a0d0e;
      --muted: #536368;
      --primary: #007a55;
      --primary-soft: rgba(0, 122, 85, 0.12);
      --primary-ring: rgba(0, 122, 85, 0.24);
      --track: #e2e8e6;
      --border: #d8e0de;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #090c0d;
        --fg: #f9fbfb;
        --muted: #a6b3b6;
        --primary: #10b981;
        --primary-soft: rgba(16, 185, 129, 0.14);
        --primary-ring: rgba(16, 185, 129, 0.26);
        --track: #192023;
        --border: #1f2629;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100svh;
      display: grid;
      place-items: center;
      padding: 24px;
      font-family: Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--fg);
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      width: 100%;
      max-width: 360px;
      text-align: center;
    }
    .badge {
      position: relative;
      width: 58px;
      height: 58px;
      margin: 0 auto 20px;
      display: grid;
      place-items: center;
    }
    .pulse {
      position: absolute;
      inset: 0;
      border-radius: 999px;
      background: var(--primary-soft);
      animation: pulse 2.2s ease-out infinite;
    }
    .icon-circle {
      position: relative;
      width: 54px;
      height: 54px;
      border-radius: 999px;
      display: grid;
      place-items: center;
      background: var(--primary-soft);
      border: 1px solid var(--primary-ring);
      color: var(--primary);
    }
    @keyframes pulse {
      0% { transform: scale(0.95); opacity: 0.7; }
      100% { transform: scale(1.45); opacity: 0; }
    }
    h1 {
      font-family: "Roboto Slab", Georgia, serif;
      font-size: 1.25rem;
      font-weight: 600;
      letter-spacing: -0.015em;
      margin: 0 0 8px;
    }
    .sub {
      color: var(--muted);
      font-size: 0.875rem;
      line-height: 1.55;
      margin: 0 0 24px;
    }
    .bar {
      height: 6px;
      border-radius: 999px;
      background: var(--track);
      overflow: hidden;
      margin-bottom: 10px;
    }
    .bar-fill {
      height: 100%;
      width: ${serverBooted ? '62%' : '28%'};
      border-radius: 999px;
      background: var(--primary);
      animation: shimmer 2.2s ease-in-out infinite;
    }
    @keyframes shimmer {
      0%, 100% { opacity: 0.82; }
      50% { opacity: 1; }
    }
    .meta {
      font-size: 0.75rem;
      color: var(--muted);
      margin: 0 0 22px;
      font-variant-numeric: tabular-nums;
    }
    .steps {
      list-style: none;
      margin: 0;
      padding: 18px 0 0;
      border-top: 1px solid var(--border);
      text-align: left;
      display: grid;
      gap: 11px;
      font-size: 0.8rem;
      font-weight: 500;
    }
    .step {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .step.pending { color: var(--muted); }
    .dot {
      width: 15px;
      height: 15px;
      border-radius: 999px;
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    .dot.done { background: var(--primary); color: #fff; font-size: 10px; }
    .dot.active {
      border: 2px solid var(--primary-soft);
      border-top-color: var(--primary);
      animation: spin 0.9s linear infinite;
    }
    .dot.pending::after {
      content: "";
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: var(--muted);
      opacity: 0.35;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <main class="wrap" role="status" aria-live="polite">
    <div class="badge" aria-hidden="true">
      <span class="pulse"></span>
      <span class="icon-circle">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>
        </svg>
      </span>
    </div>
    <h1>Waking up ${safeName}…</h1>
    <p class="sub">Our server rests when idle to stay fast and efficient. Usually ready in about a minute — we’ll take you right in.</p>
    <div class="bar"><div class="bar-fill"></div></div>
    <p class="meta">Checking status automatically every ${retrySec}s · ${params.ec2State}</p>
    <ul class="steps">
      <li class="step"><span class="dot ${serverBooted ? 'done' : 'active'}">${serverBooted ? '✓' : ''}</span><span>Waking cloud server</span></li>
      <li class="step ${serverBooted ? '' : 'pending'}"><span class="dot ${serverBooted ? 'active' : 'pending'}"></span><span>Starting ${safeName} services</span></li>
      <li class="step pending"><span class="dot pending"></span><span>Connecting your workspace</span></li>
    </ul>
  </main>
  <script>
    setTimeout(function () { window.location.reload(); }, ${retryMs});
  </script>
</body>
</html>`;
}
