import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTurn } from '../schema.js';
import { writeSession } from '../store.js';
import { loadSqlite } from './codex-storage.js';
import {
  createBoundedTurnCollector,
  homePath,
  importSignature,
  jsonlFileInfo,
  pathsOverlap,
  readFirstJsonlObjects,
  readJsonlObjects,
  readLastJsonlObjects,
  reportDiscoveryError
} from './common.js';
import { previewOf } from './preview.js';

// Google Antigravity stores conversations under:
//
//   ~/.gemini/antigravity/
//     conversation_summaries.db                         SQLite index (title, workspace_uris, hierarchy)
//     brain/<id>/.system_generated/logs/
//       transcript_full.jsonl                           untruncated step-by-step JSONL log
//       transcript.jsonl                                compact/truncated JSONL log (fallback)
//
// Antigravity's on-disk layout is not a published contract, so every field is
// read defensively. Turntrail only reads these files and never accesses
// Antigravity credentials or internal services.
export const ANTIGRAVITY_PROVIDER = 'antigravity';

export function antigravityHome(options = {}) {
  return options.antigravityHome || (options.home ? path.join(options.home, '.gemini', 'antigravity') : homePath('.gemini', 'antigravity'));
}

export async function discoverAntigravitySessions(options = {}) {
  const root = options.root || process.cwd();
  const baseDir = antigravityHome(options);
  const summaries = await readConversationSummaries(baseDir);
  const files = options.path
    ? [await jsonlFileInfo(options.path)]
    : await listAntigravityTranscripts(baseDir, options);
  const sessions = [];

  for (const file of files.slice(0, options.limit || 300)) {
    options.signal?.throwIfAborted();
    try {
      const sessionId = antigravitySessionId(file.path);
      const summary = summaries.get(sessionId);
      const isSubagent = Boolean(
        summary && (
          Number(summary.non_top_level) === 1 ||
          Number(summary.nesting_depth) > 0 ||
          summary.parent_conversation_id ||
          summary.spawner_conversation_id
        )
      );
      if (isSubagent && !options.includeSubagents) continue;

      const workspacePaths = parseWorkspaceUris(summary?.workspace_uris);
      let matchesProject = false;
      for (const workspacePath of workspacePaths) {
        if (await pathsOverlap(workspacePath, root, options)) {
          matchesProject = true;
          break;
        }
      }
      if (!options.all && !matchesProject) continue;

      const head = await readFirstJsonlObjects(file.path, 40, options);
      const tail = await readLastJsonlObjects(file.path, 40, undefined, options);
      const records = [...head, ...tail];
      const requests = records
        .filter((record) => String(record?.type || '').toUpperCase() === 'USER_INPUT')
        .map((record) => textContent(record.content))
        .filter(Boolean);
      if (records.length === 0) continue;

      const named = Boolean(summary?.title && String(summary.title).trim());
      const title = named
        ? String(summary.title).trim()
        : previewOf(requests[0] || summary?.preview || '');
      const modifiedAt = normalizeTimestamp(summary?.last_modified_time) || file.modifiedAt;

      sessions.push({
        provider: ANTIGRAVITY_PROVIDER,
        surface: 'ide',
        path: file.path,
        sessionId,
        cwd: workspacePaths[0],
        title,
        latest: previewOf(requests.at(-1) || ''),
        opening: previewOf(requests[0] || ''),
        named,
        subagent: isSubagent || undefined,
        modifiedAt,
        mtimeMs: file.mtimeMs,
        size: file.size,
        matchesProject
      });
    } catch (error) {
      reportDiscoveryError(options, file.path, error);
    }
  }

  return sessions.sort((a, b) => sessionSortMs(b) - sessionSortMs(a));
}

export async function importAntigravitySession(root, session, options = {}) {
  const collector = createBoundedTurnCollector(options);
  const sessionId = session.sessionId || antigravitySessionId(session.path);
  await readJsonlObjects(session.path, (record, lineNumber) => {
    for (const turn of antigravityRecordToTurns(record, session, lineNumber)) {
      collector.push(turn);
    }
  }, options);
  if (collector.turns.length === 0) {
    throw new Error(`No importable Antigravity turns found in ${session.path}`);
  }
  return writeSession(root, collector.turns, {
    provider: ANTIGRAVITY_PROVIDER,
    surface: session.surface || 'ide',
    sessionId: `native-antigravity-${sessionId}`,
    sourcePath: session.path,
    sourceSize: session.size,
    sourceMtimeMs: session.mtimeMs,
    importSignature: importSignature(options),
    nativeSessionId: sessionId,
    title: session.title,
    named: session.named
  });
}

export function antigravityRecordToTurns(record, session, lineNumber) {
  if (!record || typeof record !== 'object') return [];
  if (record.type === 'parse_error' || record.type === 'oversized_line') return [];

  const sessionId = session.sessionId || antigravitySessionId(session.path);
  const defaults = {
    provider: ANTIGRAVITY_PROVIDER,
    surface: session.surface || 'ide',
    sessionId: `native-antigravity-${sessionId}`
  };
  const stepIndex = Number.isInteger(record.step_index) ? record.step_index : lineNumber;
  const timestamp = record.created_at || session.modifiedAt;
  const type = String(record.type || '').toUpperCase();
  const baseMetadata = removeUndefined({
    nativeProvider: 'antigravity',
    nativeSource: record.source,
    nativeType: record.type,
    nativeSessionId: sessionId,
    nativePath: session.path,
    stepIndex,
    lineNumber,
    status: record.status,
    model: record.model,
    responseId: record.response_id,
    inputTokens: finiteNumber(record.input_tokens),
    cacheReadTokens: finiteNumber(record.cache_read_tokens),
    outputTokens: finiteNumber(record.output_tokens)
  });

  if (type === 'USER_INPUT') {
    const content = textContent(record.content);
    if (!content.trim()) return [];
    return [createTurn({
      id: `antigravity-${sessionId}-${stepIndex}`,
      role: 'user',
      timestamp,
      content,
      metadata: baseMetadata
    }, defaults)];
  }

  if (type === 'PLANNER_RESPONSE') {
    const turns = [];
    const content = textContent(record.content);
    if (content.trim()) {
      turns.push(createTurn({
        id: `antigravity-${sessionId}-${stepIndex}`,
        role: 'assistant',
        timestamp,
        content,
        metadata: baseMetadata
      }, defaults));
    }
    const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    for (const [callIndex, call] of calls.entries()) {
      if (!call || typeof call !== 'object') continue;
      const body = [`Tool call: ${call.name || 'unknown'}`];
      if (call.args !== undefined) body.push(safeJson(call.args));
      turns.push(createTurn({
        id: `antigravity-${sessionId}-${stepIndex}-tool-${callIndex}`,
        role: 'tool',
        timestamp,
        content: body.join('\n'),
        metadata: removeUndefined({
          ...baseMetadata,
          nativeType: 'tool_call',
          toolName: call.name
        })
      }, defaults));
    }
    return turns;
  }

  if (type === 'GENERIC') {
    const content = textContent(record.content);
    if (!content.trim()) return [];
    return [createTurn({
      id: `antigravity-${sessionId}-${stepIndex}`,
      role: 'tool',
      timestamp,
      content,
      metadata: removeUndefined({
        ...baseMetadata,
        exitCode: finiteNumber(record.exit_code)
      })
    }, defaults)];
  }

  if (type === 'SYSTEM_MESSAGE') {
    const content = textContent(record.content);
    if (!content.trim()) return [];
    return [createTurn({
      id: `antigravity-${sessionId}-${stepIndex}`,
      role: 'system',
      timestamp,
      content,
      metadata: baseMetadata
    }, defaults)];
  }

  return [];
}

export function antigravitySessionId(filePath) {
  const parts = path.resolve(String(filePath)).split(path.sep);
  const brainIndex = parts.lastIndexOf('brain');
  if (brainIndex >= 0 && parts[brainIndex + 1]) return parts[brainIndex + 1];
  return path.basename(filePath, path.extname(filePath));
}

export function parseWorkspaceUris(raw) {
  if (!raw) return [];
  let values = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        values = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        values = [trimmed];
      }
    } else {
      values = trimmed.split(/[\r\n,]+/).map((item) => item.trim()).filter(Boolean);
    }
  }
  const paths = [];
  for (const item of values) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const entry = item.trim();
    if (/^file:\/\//i.test(entry)) {
      try {
        paths.push(fileURLToPath(entry));
      } catch {
        // Skip malformed URI rather than failing discovery.
      }
    } else {
      paths.push(entry);
    }
  }
  return [...new Set(paths)];
}

export async function listAntigravityTranscripts(baseDir, options = {}) {
  const brainDir = path.join(baseDir, 'brain');
  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    options.signal?.throwIfAborted();
    if (!entry.isDirectory()) continue;
    const logsDir = path.join(brainDir, entry.name, '.system_generated', 'logs');
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    const compactPath = path.join(logsDir, 'transcript.jsonl');
    let chosen;
    try {
      chosen = await jsonlFileInfo(fullPath);
    } catch {
      try {
        chosen = await jsonlFileInfo(compactPath);
      } catch {
        continue;
      }
    }
    files.push(chosen);
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export async function readConversationSummaries(baseDir) {
  const map = new Map();
  const dbPath = path.join(baseDir, 'conversation_summaries.db');
  try {
    await fs.access(dbPath);
  } catch {
    return map;
  }
  const sqlite = await loadSqlite();
  if (!sqlite?.DatabaseSync) return map;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT
        conversation_id,
        title,
        preview,
        step_count,
        last_modified_time,
        workspace_uris,
        status,
        agent_name,
        parent_conversation_id,
        nesting_depth,
        non_top_level,
        spawner_conversation_id
      FROM conversation_summaries
    `).all();
    for (const row of rows) {
      if (row?.conversation_id) map.set(String(row.conversation_id), row);
    }
  } catch {
    // Missing table, locked database, or schema change: fall back to transcripts only.
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
  return map;
}

function textContent(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(textContent).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    return safeJson(value);
  }
  return String(value);
}

function sessionSortMs(session) {
  const parsed = Date.parse(session?.modifiedAt || '');
  return Number.isFinite(parsed) ? parsed : session?.mtimeMs || 0;
}

function normalizeTimestamp(value) {
  if (!value) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value ?? '');
  }
}

function removeUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}
