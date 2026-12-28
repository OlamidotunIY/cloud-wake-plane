export function renderWakingHtml(params: {
  displayName: string;
  retryAfterSeconds: number;
  ec2State: string;
}): string {
  const safeName = params.displayName
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const retryMs = Math.max(4, params.retryAfterSeconds) * 1000;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="${Math.max(4, params.retryAfterSeconds)}" />
  <title>Starting ${safeName}…</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #0b1120; color: #e2e8f0;
    }
    .card {
      max-width: 420px; padding: 2rem; border-radius: 14px;
      background: #111827; border: 1px solid #1f2937; text-align: center;
      box-shadow: 0 20px 45px rgba(0, 0, 0, 0.4);
    }
    .spinner {
      width: 36px; height: 36px; margin: 0 auto 1rem;
      border: 3px solid #334155; border-top-color: #38bdf8;
      border-radius: 50%; animation: spin 0.9s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    h1 { font-size: 1.2rem; margin: 0 0 0.5rem; }
    p { color: #94a3b8; font-size: 0.95rem; line-height: 1.5; margin: 0.4rem 0; }
    .state { font-size: 0.8rem; color: #64748b; margin-top: 1rem; }
  </style>
</head>
<body>
  <main class="card">
    <div class="spinner" aria-hidden="true"></div>
    <h1>Waking up ${safeName}</h1>
    <p>This test environment scales down when idle to save cloud credit. It is booting now and usually takes 45–90 seconds.</p>
    <p>This page will automatically retry…</p>
    <p class="state">Instance state: ${params.ec2State}</p>
  </main>
  <script>
    setTimeout(function () { window.location.reload(); }, ${retryMs});
  </script>
</body>
</html>`;
}
