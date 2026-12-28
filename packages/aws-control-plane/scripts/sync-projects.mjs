#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';

const controlPlaneUrl = (process.env.CONTROL_PLANE_URL ?? '').replace(/\/+$/, '');
const controlPlaneSecret = process.env.CONTROL_PLANE_SECRET ?? '';
const configPath = process.argv[2] ?? path.resolve(process.cwd(), 'config/projects.json');

if (!controlPlaneUrl || !controlPlaneSecret) {
  console.error('Set CONTROL_PLANE_URL and CONTROL_PLANE_SECRET environment variables first.');
  process.exit(1);
}

if (!fs.existsSync(configPath)) {
  console.error(`Config file not found: ${configPath}`);
  process.exit(1);
}

const projects = JSON.parse(fs.readFileSync(configPath, 'utf8'));
if (!Array.isArray(projects)) {
  console.error('Project config must be a JSON array.');
  process.exit(1);
}

for (const project of projects) {
  const res = await fetch(`${controlPlaneUrl}/projects/${encodeURIComponent(project.projectId)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-wake-token': controlPlaneSecret,
    },
    body: JSON.stringify(project),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`Failed syncing ${project.projectId} (${res.status}): ${text}`);
    process.exit(1);
  }
  console.log(`Synced ${project.projectId}: ${res.status}`);
}
