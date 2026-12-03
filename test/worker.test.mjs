// Проверки обработчика как отдельного процесса на временной БД.
// Запуск: npm test (длится около 30 секунд из-за удержания блокировки).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(path.join(tmpdir(), 'filelab-test-'));
process.env.DATA_DIR = dataDir;
const { openDb } = await import('../src/db.mjs');
const db = openDb();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const P = JSON.stringify({ columns: 2, cellWidth: 4, cellHeight: 4, gap: 0 });

function addJob(state = 'queued') {
  const id = randomUUID();
  const dir = path.join(dataDir, 'jobs', id);
  mkdirSync(path.join(dir, 'input'), { recursive: true });
  copyFileSync(path.join(root, 'test/fixtures/red.png'), path.join(dir, 'input/01.png'));
  copyFileSync(path.join(root, 'test/fixtures/blue.png'), path.join(dir, 'input/02.png'));
  db.prepare('INSERT INTO jobs (id, state, params, created_at, started_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, state, P, new Date().toISOString(), state === 'running' ? new Date().toISOString() : null);
  db.prepare('INSERT INTO job_inputs VALUES (?, 1, ?, ?, ?)').run(id, 'red.png', '01.png', 76);
  db.prepare('INSERT INTO job_inputs VALUES (?, 2, ?, ?, ?)').run(id, 'blue.png', '02.png', 76);
  return { id, dir };
}

function startWorker(env = {}) {
  const events = [];
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'worker.mjs')], {
    env: { ...process.env, DATA_DIR: dataDir, MAX_CONCURRENT_JOBS: '1', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) { try { events.push(JSON.parse(line)); } catch {} }
  });
  const stop = () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGTERM'); });
  return { events, stop };
}

const stateOf = (id) => db.prepare('SELECT state, error_code FROM jobs WHERE id = ?').get(id);
async function waitState(id, states, ms) {
  for (let t = 0; t < ms; t += 100) {
    if (states.includes(stateOf(id).state)) return stateOf(id);
    await sleep(100);
  }
  return stateOf(id);
}

test('БД заблокирована 12 с во время завершения: итог откладывается и дописывается после освобождения', async () => {
  const worker = startWorker({ TEST_DELAY_MS: '1500' });
  try {
    const first = addJob();
    const second = addJob();
    assert.equal((await waitState(first.id, ['running'], 5000)).state, 'running');
    db.exec('BEGIN IMMEDIATE');           // чужая транзакция держит блокировку записи
    // 12 с — больше двух busy_timeout (5 с): обработчик сначала может прождать 5 с
    // на выборе следующего задания, и только потом попытаться записать итог.
    // При 12 с эта попытка гарантированно упрётся в блокировку и будет отложена.
    await sleep(12000);
    assert.equal(stateOf(first.id).state, 'running');
    assert.ok(existsSync(path.join(first.dir, 'completion.json')), 'итог сохранён на диске');
    db.exec('COMMIT');
    assert.equal((await waitState(first.id, ['succeeded', 'failed'], 8000)).state, 'succeeded');
    assert.equal((await waitState(second.id, ['succeeded', 'failed'], 8000)).state, 'succeeded');
    assert.ok(!existsSync(path.join(first.dir, 'completion.json')), 'файл итога удалён после записи');
    assert.ok(worker.events.some((e) => e.event === 'completion_deferred' && e.jobId === first.id));
  } finally {
    await worker.stop();
  }
});

test('после перезапуска обработчика итог из completion.json дописывается в БД', async () => {
  const job = addJob('running');
  mkdirSync(path.join(job.dir, 'results'));
  writeFileSync(path.join(job.dir, 'results/layout.json'), '{}\n');
  writeFileSync(path.join(job.dir, 'completion.json'), JSON.stringify({
    state: 'succeeded', finishedAt: new Date().toISOString(),
    results: [{ name: 'layout.json', size: 3 }], summary: null }));
  const worker = startWorker();
  try {
    assert.equal((await waitState(job.id, ['succeeded', 'failed'], 5000)).state, 'succeeded');
  } finally {
    await worker.stop();
  }
});

test('восстановление: interrupted ставится только после подтверждённой остановки процесса', async () => {
  const job = addJob('running');
  mkdirSync(path.join(job.dir, 'output.tmp'));
  // Оставшийся от упавшего обработчика процесс, который игнорирует SIGTERM.
  const orphan = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
    path.join(root, 'process-job.mjs'), job.dir], { stdio: 'ignore' });
  let orphanExited = false;
  orphan.on('exit', () => { orphanExited = true; });
  await sleep(300);
  const worker = startWorker();
  try {
    const result = await waitState(job.id, ['failed', 'succeeded'], 15000);
    assert.deepEqual({ ...result }, { state: 'failed', error_code: 'interrupted' });
    assert.equal(orphanExited, true, 'старый процесс действительно завершён');
    assert.ok(!existsSync(path.join(job.dir, 'output.tmp')), 'временный каталог удалён');
    const order = worker.events.filter((e) => e.jobId === job.id).map((e) => e.event);
    assert.ok(order.indexOf('orphan_stopped') < order.indexOf('job_interrupted'), order.join(' → '));
  } finally {
    await worker.stop();
  }
});
