import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_PROVIDER_TIMEOUT_MS } from './http.js';
import { ProviderContractError, validateUsagePayload } from './provider-contracts.js';

const execFileAsync = promisify(execFile);

// Antigravity quota, read via the official `agy usage --json` CLI command.
// Turntrail never reads Antigravity credential files or internal endpoints:
// the official CLI owns sign-in and token refresh.
export async function findAgyBinary(options = {}) {
  const candidates = [];
  if (typeof options.agyBinary === 'string' && options.agyBinary.trim()) {
    candidates.push(options.agyBinary.trim());
  }
  const home = options.home || os.homedir();
  const exe = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const pathEnv = options.env?.PATH ?? (options.home ? '' : process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, exe));
  }
  candidates.push(path.join(home, '.gemini', 'bin', exe));

  for (const candidate of [...new Set(candidates)]) {
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next location.
    }
  }
  return undefined;
}

export async function fetchAntigravityUsage(options = {}) {
  const runner = options.execFile || defaultExecFile;
  const binary = options.agyBinary || (await findAgyBinary(options));
  if (!binary) {
    const error = new Error('Antigravity CLI (`agy`) was not found. Install it or set `agyBinary`.');
    error.code = 'CLI_NOT_FOUND';
    throw error;
  }

  let stdout = '';
  let stderr = '';
  try {
    const result = await runner(binary, ['usage', '--json'], {
      timeout: Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_PROVIDER_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    });
    stdout = String(result?.stdout || '');
    stderr = String(result?.stderr || '');
  } catch (caught) {
    const combined = `${caught?.stdout || ''}\n${caught?.stderr || ''}\n${caught?.message || ''}`;
    if (/not signed in|please sign in|run 'agy login'/i.test(combined)) {
      const error = new Error('Antigravity CLI is not signed in. Run `agy login` and try again.');
      error.code = 'AUTH_EXPIRED';
      throw error;
    }
    throw new Error(`Antigravity usage command failed: ${String(caught?.stderr || caught?.message || 'unknown error').trim()}`);
  }

  if (!stdout.trim() && /not signed in|please sign in|run 'agy login'/i.test(stderr)) {
    const error = new Error('Antigravity CLI is not signed in. Run `agy login` and try again.');
    error.code = 'AUTH_EXPIRED';
    throw error;
  }

  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new ProviderContractError('antigravity', 'usage response');
  }

  if (payload?.status && String(payload.status).toUpperCase() !== 'SUCCESS') {
    const message = String(payload?.error || payload?.response || payload.status).trim();
    if (/not signed in|please sign in/i.test(message)) {
      const error = new Error('Antigravity CLI is not signed in. Run `agy login` and try again.');
      error.code = 'AUTH_EXPIRED';
      throw error;
    }
    throw new Error(`Antigravity usage failed: ${message}`);
  }

  return validateUsagePayload('antigravity', payload, normalizeAntigravityUsage(payload, options));
}

// Observed `agy usage --json` payload:
// {
//   "status": "SUCCESS",
//   "command": {
//     "name": "usage",
//     "data": {
//       "groups": [
//         {
//           "name": "Gemini Models",
//           "description": "Models within this group: ...",
//           "buckets": [
//             {
//               "id": "gemini-weekly",
//               "name": "Weekly Limit Remaining",
//               "description": "...",
//               "window": "weekly",
//               "remaining_fraction": 0.42,
//               "reset_time": "2027-01-08T00:00:00Z"
//             }
//           ]
//         }
//       ]
//     }
//   }
// }
export function normalizeAntigravityUsage(payload, options = {}) {
  const groups = payload?.command?.data?.groups;
  const windows = [];

  if (Array.isArray(groups)) {
    for (const group of groups) {
      if (!group || typeof group !== 'object') continue;
      const groupName = typeof group.name === 'string' && group.name.trim() ? group.name.trim() : 'Antigravity';
      const buckets = Array.isArray(group.buckets) ? group.buckets : [];
      for (const bucket of buckets) {
        if (!bucket || typeof bucket !== 'object') continue;
        const fraction = finiteNumber(bucket.remaining_fraction);
        if (fraction === undefined) continue;
        const clamped = Math.max(0, Math.min(1, fraction));
        const remainingPercent = roundPercent(clamped * 100);
        const usedPercent = roundPercent(100 - remainingPercent);
        const windowSeconds = inferWindowSeconds(bucket.window, bucket.id, bucket.name);
        const resetsAt = toIso(bucket.reset_time);
        const shortWindow = shortWindowLabel(bucket.window, bucket.name, windowSeconds);
        const label = shortWindow ? `${groupName} · ${shortWindow}` : groupName;
        const detail = typeof bucket.description === 'string' && bucket.description.trim()
          ? bucket.description.trim()
          : typeof group.description === 'string' && group.description.trim()
            ? group.description.trim()
            : undefined;
        windows.push(withoutUndefined({
          key: typeof bucket.id === 'string' && bucket.id.trim() ? bucket.id.trim() : `${slug(groupName)}-${slug(shortWindow || 'limit')}`,
          label,
          usedPercent,
          remainingPercent,
          resetsAt,
          windowSeconds,
          exhausted: remainingPercent <= 0 || undefined,
          detail
        }));
      }
    }
  }

  return withoutUndefined({
    fetchedAt: (options.now ? new Date(options.now) : new Date()).toISOString(),
    windows,
    limitReached: windows.some((window) => window.exhausted),
    plan: typeof options.plan === 'string' && options.plan.trim() ? options.plan.trim() : undefined
  });
}

async function defaultExecFile(binary, args, options) {
  return execFileAsync(binary, args, options);
}

function inferWindowSeconds(windowName, id, label) {
  const value = `${windowName || ''} ${id || ''} ${label || ''}`.toLowerCase();
  if (/\bweekly\b|\bweek\b|7d/.test(value)) return 7 * 24 * 60 * 60;
  if (/\b5[- ]?h\b|\bfive[- _]?hour\b|5[- _]?hour/.test(value)) return 5 * 60 * 60;
  if (/\bmonthly\b|\bmonth\b|30d/.test(value)) return 30 * 24 * 60 * 60;
  if (/\bdaily\b|\bday\b|24h/.test(value)) return 24 * 60 * 60;
  return undefined;
}

function shortWindowLabel(windowName, bucketName, windowSeconds) {
  if (windowSeconds === 7 * 24 * 60 * 60) return 'Weekly';
  if (windowSeconds === 5 * 60 * 60) return '5h';
  if (windowSeconds === 24 * 60 * 60) return 'Daily';
  if (windowSeconds === 30 * 24 * 60 * 60) return 'Monthly';
  if (typeof windowName === 'string' && windowName.trim()) return windowName.trim();
  if (typeof bucketName === 'string' && bucketName.trim()) return bucketName.trim();
  return undefined;
}

function toIso(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function roundPercent(value) {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function slug(value) {
  return String(value || 'window').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'window';
}

function withoutUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
