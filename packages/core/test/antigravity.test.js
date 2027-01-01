import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  antigravityRecordToTurns,
  antigravitySessionId,
  discoverNativeSessions,
  fetchAntigravityUsage,
  importNativeSession,
  initStore,
  normalizeAntigravityUsage,
  normalizeNativeProvider,
  normalizeProvider,
  parseWorkspaceUris,
  readAllTurns,
  scanUsage,
  summarizeUsage,
  USAGE_AGENTS,
  validateUsagePayload
} from '../src/index.js';
import { loadSqlite } from '../src/adapters/codex-storage.js';

async function makeSandbox() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-antigravity-'));
  const agyHome = path.join(home, '.gemini', 'antigravity');
  const root = path.join(home, 'workspace');
  await fs.mkdir(agyHome, { recursive: true });
  await fs.mkdir(root, { recursive: true });
  return { home, agyHome, root, options: { home, root, antigravityHome: agyHome } };
}

async function writeTranscript(agyHome, id, records, fileName = 'transcript_full.jsonl') {
  const logsDir = path.join(agyHome, 'brain', id, '.system_generated', 'logs');
  await fs.mkdir(logsDir, { recursive: true });
  const filePath = path.join(logsDir, fileName);
  await fs.writeFile(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return filePath;
}

async function writeSummariesDb(agyHome, rows) {
  const sqlite = await loadSqlite();
  assert.ok(sqlite?.DatabaseSync, 'node:sqlite is required for SQLite summary tests');
  const dbPath = path.join(agyHome, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      non_top_level INTEGER NOT NULL DEFAULT 0,
      spawner_conversation_id TEXT NOT NULL DEFAULT ''
    )
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, agent_name, parent_conversation_id,
      nesting_depth, non_top_level, spawner_conversation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      row.conversation_id,
      row.title || '',
      row.preview || '',
      row.step_count || 0,
      row.last_modified_time || '2027-01-01T00:00:00.000Z',
      row.workspace_uris || '',
      row.status || 'CASCADE_RUN_STATUS_IDLE',
      row.agent_name || '',
      row.parent_conversation_id || '',
      row.nesting_depth || 0,
      row.non_top_level || 0,
      row.spawner_conversation_id || ''
    );
  }
  db.close();
}

test('provider aliases recognize antigravity, agy, and google-antigravity', () => {
  assert.equal(normalizeNativeProvider('antigravity'), 'antigravity');
  assert.equal(normalizeNativeProvider('agy'), 'antigravity');
  assert.equal(normalizeNativeProvider('google-antigravity'), 'antigravity');
  assert.equal(normalizeProvider('antigravity'), 'antigravity');
  assert.equal(normalizeProvider('agy'), 'antigravity');
  assert.equal(normalizeProvider('google-antigravity'), 'antigravity');
});

test('parseWorkspaceUris decodes JSON arrays, comma lists, and file URIs', () => {
  const dirA = path.join(os.tmpdir(), 'proj a');
  const dirB = path.join(os.tmpdir(), 'proj-b');
  assert.deepEqual(parseWorkspaceUris(JSON.stringify([pathToFileURL(dirA).href, pathToFileURL(dirB).href])), [dirA, dirB]);
  assert.deepEqual(parseWorkspaceUris(`${pathToFileURL(dirA).href},${pathToFileURL(dirB).href}`), [dirA, dirB]);
  assert.deepEqual(parseWorkspaceUris(''), []);
});

test('antigravitySessionId extracts conversation UUID from brain path', () => {
  const sample = path.join('/tmp', '.gemini', 'antigravity', 'brain', 'abc-123', '.system_generated', 'logs', 'transcript_full.jsonl');
  assert.equal(antigravitySessionId(sample), 'abc-123');
});

test('discovers matching workspace chats, hides subagents by default, and prefers transcript_full.jsonl', async () => {
  const { home, agyHome, root, options } = await makeSandbox();
  try {
    const other = path.join(home, 'other-project');
    await fs.mkdir(other, { recursive: true });

    await writeTranscript(agyHome, 'main-1', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2027-01-01T00:00:00Z', content: 'Add tests' }
    ], 'transcript.jsonl');
    const fullPath = await writeTranscript(agyHome, 'main-1', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2027-01-01T00:00:00Z', content: 'Add comprehensive unit tests' }
    ], 'transcript_full.jsonl');
    await writeTranscript(agyHome, 'sub-1', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2027-01-01T00:01:00Z', content: 'Subagent task' }
    ]);
    await writeTranscript(agyHome, 'other-1', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2027-01-01T00:02:00Z', content: 'Unrelated project chat' }
    ]);

    await writeSummariesDb(agyHome, [
      {
        conversation_id: 'main-1',
        title: 'Add unit tests',
        workspace_uris: JSON.stringify([pathToFileURL(root).href]),
        last_modified_time: '2027-01-01T00:05:00Z'
      },
      {
        conversation_id: 'sub-1',
        title: 'Research helper',
        workspace_uris: JSON.stringify([pathToFileURL(root).href]),
        parent_conversation_id: 'main-1',
        nesting_depth: 1,
        non_top_level: 1,
        last_modified_time: '2027-01-01T00:04:00Z'
      },
      {
        conversation_id: 'other-1',
        title: 'Other chat',
        workspace_uris: JSON.stringify([pathToFileURL(other).href]),
        last_modified_time: '2027-01-01T00:06:00Z'
      }
    ]);

    const scoped = await discoverNativeSessions('antigravity', options);
    assert.deepEqual(scoped.map((s) => s.sessionId), ['main-1']);
    assert.equal(scoped[0].path, fullPath);
    assert.equal(scoped[0].title, 'Add unit tests');
    assert.equal(scoped[0].named, true);

    const withSubagents = await discoverNativeSessions('antigravity', { ...options, includeSubagents: true });
    assert.deepEqual(withSubagents.map((s) => s.sessionId), ['main-1', 'sub-1']);
    assert.equal(withSubagents[1].subagent, true);

    const everywhere = await discoverNativeSessions('antigravity', { ...options, all: true });
    assert.deepEqual(everywhere.map((s) => s.sessionId), ['other-1', 'main-1']);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('falls back cleanly when conversation_summaries.db is missing', async () => {
  const { home, agyHome, options } = await makeSandbox();
  try {
    await writeTranscript(agyHome, 'no-db-1', [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2027-01-01T00:00:00Z', content: 'Hello from transcript only' }
    ], 'transcript.jsonl');

    const scoped = await discoverNativeSessions('antigravity', options);
    assert.equal(scoped.length, 0);

    const everywhere = await discoverNativeSessions('antigravity', { ...options, all: true });
    assert.equal(everywhere.length, 1);
    assert.equal(everywhere[0].sessionId, 'no-db-1');
    assert.equal(everywhere[0].named, false);
    assert.equal(everywhere[0].title, 'Hello from transcript only');
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('imports user, planner, tool call, tool result, and system turns with token metadata', async () => {
  const { home, agyHome, root, options } = await makeSandbox();
  try {
    await initStore(root);
    await writeTranscript(agyHome, 'sess-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2027-01-01T00:00:00Z',
        content: 'Run tests'
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2027-01-01T00:00:02Z',
        model: 'gemini-helium-high',
        response_id: 'resp-1',
        input_tokens: 1200,
        cache_read_tokens: 800,
        output_tokens: 150,
        thinking: 'Run the unit tests first.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }]
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2027-01-01T00:00:04Z',
        content: 'All tests passed.'
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2027-01-01T00:00:05Z',
        content: 'Background task complete.'
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2027-01-01T00:00:06Z',
        model: 'gemini-helium-high',
        response_id: 'resp-2',
        input_tokens: 400,
        cache_read_tokens: 1400,
        output_tokens: 80,
        content: 'Everything passes cleanly.'
      }
    ]);
    await writeSummariesDb(agyHome, [
      {
        conversation_id: 'sess-1',
        title: 'Test run',
        workspace_uris: JSON.stringify([pathToFileURL(root).href]),
        last_modified_time: '2027-01-01T00:00:06Z'
      }
    ]);

    const imported = await importNativeSession(root, 'antigravity', { ...options, last: true });
    assert.equal(imported.turnCount, 5);

    const turns = await readAllTurns(root);
    assert.deepEqual(turns.map((t) => t.role), ['user', 'tool', 'tool', 'system', 'assistant']);
    assert.equal(turns[0].provider, 'antigravity');
    assert.match(turns[1].content, /Tool call: run_command/);
    assert.equal(turns[1].metadata.model, 'gemini-helium-high');
    assert.equal(turns[1].metadata.inputTokens, 1200);
    assert.equal(turns[1].metadata.cacheReadTokens, 800);
    assert.equal(turns[1].metadata.outputTokens, 150);
    assert.equal(turns[2].metadata.exitCode, 0);
    assert.equal(turns[4].content, 'Everything passes cleanly.');

    const second = await importNativeSession(root, 'antigravity', { ...options, last: true });
    assert.equal(second.unchanged, true);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('antigravityRecordToTurns ignores parse errors and oversized placeholders', () => {
  const session = { sessionId: 'x', path: '/tmp/brain/x/.system_generated/logs/transcript_full.jsonl' };
  assert.deepEqual(antigravityRecordToTurns({ type: 'parse_error' }, session, 1), []);
  assert.deepEqual(antigravityRecordToTurns({ type: 'oversized_line' }, session, 2), []);
});

test('scanUsage aggregates Antigravity PLANNER_RESPONSE tokens and deduplicates response_id', async () => {
  const { home, agyHome, root, options } = await makeSandbox();
  try {
    assert.ok(USAGE_AGENTS.includes('antigravity'));
    const now = new Date('2027-01-01T12:00:00.000Z');
    await writeTranscript(agyHome, 'usage-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2027-01-01T10:00:00.000Z',
        content: 'Hello'
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2027-01-01T10:01:00.000Z',
        model: 'gemini-helium-high',
        response_id: 'r-dup',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
        content: 'First reply'
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2027-01-01T10:01:01.000Z',
        model: 'gemini-helium-high',
        response_id: 'r-dup',
        input_tokens: 1000,
        cache_read_tokens: 500,
        output_tokens: 200,
        content: 'Duplicate event'
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2027-01-01T10:02:00.000Z',
        model: 'gemini-helium-high',
        response_id: 'r-2',
        input_tokens: 300,
        cache_read_tokens: 1200,
        output_tokens: 100,
        content: 'Second reply'
      }
    ]);
    await writeSummariesDb(agyHome, [
      {
        conversation_id: 'usage-1',
        title: 'Usage test chat',
        workspace_uris: JSON.stringify([pathToFileURL(root).href]),
        last_modified_time: '2027-01-01T10:02:00.000Z'
      }
    ]);

    const usageOpts = {
      ...options,
      claudeHome: path.join(home, '.claude'),
      codexHome: path.join(home, '.codex'),
      copilotHome: path.join(home, '.copilot'),
      vscodeUserDirs: [],
      persist: false,
      now: () => now.getTime()
    };
    const index = await scanUsage(usageOpts);
    const summary = summarizeUsage(index, { days: 7, now: () => now.getTime() });
    assert.equal(summary.windows.antigravity.today.fresh, 1300);
    assert.equal(summary.windows.antigravity.today.cacheRead, 1700);
    assert.equal(summary.windows.antigravity.today.output, 300);
    assert.equal(summary.windows.antigravity.today.calls, 2);
    assert.equal(summary.windows.antigravity.today.total, 3300);
    assert.equal(summary.byModel.find((m) => m.agent === 'antigravity')?.label, 'gemini-helium-high');
    assert.equal(summary.byProject.find((p) => p.agent === 'antigravity')?.label, path.basename(root));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('normalizeAntigravityUsage converts weekly and 5h buckets and clamps fractions', () => {
  const payload = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Synthetic model group',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                description: 'Refreshes in 4 days.',
                window: 'weekly',
                remaining_fraction: 0.425,
                reset_time: '2027-01-08T00:00:00Z'
              },
              {
                id: 'gemini-5h',
                name: '5-Hour Limit Remaining',
                window: 'five_hour',
                remaining_fraction: 0,
                reset_time: '2027-01-01T05:00:00Z'
              }
            ]
          }
        ]
      }
    }
  };
  const usage = normalizeAntigravityUsage(payload, { now: '2027-01-01T01:00:00.000Z' });
  assert.equal(usage.windows.length, 2);
  assert.equal(usage.limitReached, true);
  assert.equal(usage.windows[0].key, 'gemini-weekly');
  assert.equal(usage.windows[0].label, 'Gemini Models · Weekly');
  assert.equal(usage.windows[0].remainingPercent, 42.5);
  assert.equal(usage.windows[0].usedPercent, 57.5);
  assert.equal(usage.windows[0].windowSeconds, 7 * 24 * 60 * 60);
  assert.equal(usage.windows[1].label, 'Gemini Models · 5h');
  assert.equal(usage.windows[1].windowSeconds, 5 * 60 * 60);
  assert.equal(usage.windows[1].exhausted, true);
  assert.doesNotThrow(() => validateUsagePayload('antigravity', payload, usage));
});

test('fetchAntigravityUsage maps auth, contract, and missing-binary errors loudly', async () => {
  const validPayload = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.8,
                reset_time: '2027-01-08T00:00:00Z'
              }
            ]
          }
        ]
      }
    }
  };

  const ok = await fetchAntigravityUsage({
    agyBinary: '/fake/agy',
    execFile: async () => ({ stdout: JSON.stringify(validPayload), stderr: '' })
  });
  assert.equal(ok.windows[0].remainingPercent, 80);
  assert.equal(ok.limitReached, false);

  await assert.rejects(
    () => fetchAntigravityUsage({
      agyBinary: '/fake/agy',
      execFile: async () => {
        const err = new Error('exit 1');
        err.stderr = 'Error: Please sign in to view account usage.';
        throw err;
      }
    }),
    (err) => err.code === 'AUTH_EXPIRED'
  );

  await assert.rejects(
    () => fetchAntigravityUsage({
      agyBinary: '/fake/agy',
      execFile: async () => ({ stdout: '{"status":"SUCCESS","command":{"name":"usage","data":{}}}', stderr: '' })
    }),
    (err) => err.code === 'PROVIDER_CONTRACT_CHANGED'
  );

  await assert.rejects(
    () => fetchAntigravityUsage({
      agyBinary: '/fake/agy',
      execFile: async () => ({ stdout: 'not-json', stderr: '' })
    }),
    (err) => err.code === 'PROVIDER_CONTRACT_CHANGED'
  );

  const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'turntrail-no-agy-'));
  try {
    await assert.rejects(
      () => fetchAntigravityUsage({ home: emptyHome, env: { PATH: '' } }),
      (err) => err.code === 'CLI_NOT_FOUND'
    );
  } finally {
    await fs.rm(emptyHome, { recursive: true, force: true });
  }
});
