// Обработчик очереди. Отдельная служба: берёт задания из SQLite и на каждое
// запускает дочерний процесс process-job.mjs. Не больше MAX_CONCURRENT_JOBS одновременно.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { readdir, stat, rm } from 'node:fs/promises';
import path from 'node:path';
import { config, appDir, jobDir, log } from './src/config.mjs';
import { openDb, transaction } from './src/db.mjs';
import { isBusy, saveCompletion, loadCompletion, removeCompletion, applyCompletion } from './src/completion.mjs';
import { stopJobProcesses } from './src/recovery.mjs';

const db = openDb();
const running = new Map();  // id -> дочерний процесс, который сейчас работает
const pending = new Map();  // id -> итог, который ещё не записан в БД
const orphans = new Set();  // id заданий, чьи старые процессы пока не удалось остановить
let stopping = false;
let ticking = false;

const now = () => new Date().toISOString();
const errText = (error) => String(error?.message || error);

// ---------- Запись итога с повтором ----------

// Итог сначала сохраняется в памяти и в completion.json, потом пишется в БД.
// Если БД занята, итог остаётся в pending и повторяется на каждом тике.
async function complete(id, outcome) {
  pending.set(id, outcome);
  try {
    await saveCompletion(id, outcome);
  } catch (error) {
    // Файл не записался — итог всё равно есть в памяти и будет повторён.
    log('completion_file_error', { jobId: id, message: errText(error) });
  }
  await flushCompletion(id);
}

const flushing = new Set(); // защита от двух одновременных записей одного итога

async function flushCompletion(id) {
  const outcome = pending.get(id);
  if (!outcome || flushing.has(id)) return;
  flushing.add(id);
  try {
    const changed = applyCompletion(db, id, outcome);
    pending.delete(id);
    await removeCompletion(id).catch(() => {});
    if (changed === 0) {
      log('completion_skipped', { jobId: id, reason: 'задание уже не running' });
    } else if (outcome.state === 'succeeded') {
      log('job_succeeded', { jobId: id, results: outcome.results.map((r) => r.name) });
    } else {
      log('job_failed', { jobId: id, code: outcome.errorCode, message: outcome.errorMessage });
    }
  } catch (error) {
    log('completion_deferred', { jobId: id, state: outcome.state, busy: isBusy(error), message: errText(error) });
  } finally {
    flushing.delete(id);
  }
}

const failed = (code, message) => ({ state: 'failed', finishedAt: now(), errorCode: code, errorMessage: message });

// ---------- Восстановление после сбоя ----------

// Задания в running при старте остались от упавшего обработчика.
// 1) Если есть completion.json — обработка закончилась, просто дописываем итог.
// 2) Иначе находим и останавливаем процессы задания; только после ПОДТВЕРЖДЁННОЙ
//    остановки удаляем временный каталог и объявляем interrupted.
async function recoverOne(id) {
  const saved = await loadCompletion(id).catch((error) => {
    log('completion_file_error', { jobId: id, message: errText(error) });
    return null;
  });
  if (saved) {
    orphans.delete(id);
    log('completion_recovered', { jobId: id, state: saved.state });
    pending.set(id, saved);
    await flushCompletion(id);
    return;
  }
  const result = await stopJobProcesses(id);
  if (!result.stopped) {
    orphans.add(id); // задание остаётся running, повторим на следующем тике
    log('orphan_stop_failed', { jobId: id, pids: result.pids, reason: result.reason });
    return;
  }
  orphans.delete(id);
  if (result.pids.length) log('orphan_stopped', { jobId: id, pids: result.pids });
  try {
    await rm(path.join(jobDir(id), 'output.tmp'), { recursive: true, force: true });
  } catch (error) {
    log('cleanup_error', { jobId: id, message: errText(error) });
  }
  await complete(id, failed('interrupted',
    'Обработка прервана: обработчик был остановлен аварийно. Отправьте файлы заново.'));
  log('job_interrupted', { jobId: id });
}

async function recoverAll() {
  let rows;
  try {
    rows = db.prepare("SELECT id FROM jobs WHERE state = 'running'").all();
  } catch (error) {
    log('recovery_error', { message: errText(error) });
    return false;
  }
  for (const { id } of rows) {
    if (!running.has(id) && !pending.has(id)) await recoverOne(id);
  }
  return true;
}

// ---------- Очередь ----------

// Атомарно забрать самое старое задание. Транзакция короткая.
function claimNext() {
  return transaction(db, () => {
    const row = db.prepare(
      "SELECT id, params FROM jobs WHERE state = 'queued' ORDER BY created_at, seq LIMIT 1").get();
    if (!row) return null;
    const changed = db.prepare(
      "UPDATE jobs SET state = 'running', started_at = ? WHERE id = ? AND state = 'queued'")
      .run(now(), row.id);
    return changed.changes === 1 ? row : null;
  });
}

function startJob(job) {
  const names = db.prepare('SELECT original_name FROM job_inputs WHERE job_id = ? ORDER BY position')
    .all(job.id).map((r) => r.original_name);
  const child = spawn(
    process.execPath,
    [path.join(appDir, 'process-job.mjs'), jobDir(job.id), job.params, JSON.stringify(names)],
    { cwd: jobDir(job.id), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }, // без shell
  );
  running.set(job.id, child);
  try {
    writeFileSync(path.join(jobDir(job.id), 'child.pid'), `${child.pid}\n`);
    db.prepare('UPDATE jobs SET child_pid = ? WHERE id = ?').run(child.pid, job.id);
  } catch (error) {
    // PID нужен только для журнала: восстановление ищет процессы задания по /proc.
    log('pid_save_error', { jobId: job.id, childPid: child.pid, message: errText(error) });
  }
  log('job_started', { jobId: job.id, childPid: child.pid, running: running.size });

  let stdout = '';
  child.stdout.on('data', (chunk) => { if (stdout.length < 10_000) stdout += chunk; });
  child.stderr.on('data', (chunk) => log('job_stderr', { jobId: job.id, text: String(chunk).slice(0, 500) }));

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    log('job_timeout', { jobId: job.id, childPid: child.pid, limitMs: config.jobTimeoutMs });
    child.kill('SIGKILL');
  }, config.jobTimeoutMs);

  child.on('close', (code, signal) => {
    clearTimeout(timer);
    finishJob(job.id, { code, signal, timedOut, stdout })
      .catch((error) => log('worker_error', { jobId: job.id, message: errText(error) }))
      .finally(() => running.delete(job.id));
  });
}

// Определить итог по коду выхода. Успех — только если каталог results действительно есть.
async function finishJob(id, { code, signal, timedOut, stdout }) {
  const last = stdout.trim().split('\n').pop() || '{}';
  let report = {};
  try { report = JSON.parse(last); } catch {}

  let outcome;
  if (timedOut) {
    outcome = failed('timeout', `Обработка дольше ${config.jobTimeoutMs / 1000} с остановлена`);
  } else if (signal) {
    outcome = failed('interrupted', `Обработка прервана сигналом ${signal}`);
  } else if (code === 0 && report.ok) {
    const outDir = path.join(jobDir(id), 'results');
    const results = [];
    for (const name of (await readdir(outDir)).sort()) {
      results.push({ name, size: (await stat(path.join(outDir, name))).size });
    }
    outcome = { state: 'succeeded', finishedAt: now(), results, summary: report.summary ?? null };
  } else if (code === 3) {
    outcome = failed(report.code || 'invalid_input', report.message || 'Непригодный вход');
  } else {
    outcome = failed('processing_error', `Обработка завершилась с ошибкой (код ${code}, сигнал ${signal})`);
  }
  if (outcome.state === 'failed') {
    await rm(path.join(jobDir(id), 'output.tmp'), { recursive: true, force: true }).catch(() => {});
  }
  await complete(id, outcome);
}

// Главный цикл: 1) дописать отложенные итоги; 2) повторить остановку старых процессов;
// 3) забрать новые задания, пока есть свободные места.
async function tick() {
  if (stopping || ticking) return;
  ticking = true;
  try {
    for (const id of [...pending.keys()]) await flushCompletion(id);
    for (const id of [...orphans]) await recoverOne(id);
    // Неостановленные старые процессы ещё занимают ресурсы — считаем их в лимите.
    while (!stopping && running.size + orphans.size < config.maxConcurrentJobs) {
      const job = claimNext();
      if (!job) break;
      startJob(job);
    }
  } catch (error) {
    // Например, SQLITE_BUSY при выборе задания: повторим на следующем тике.
    log('claim_error', { busy: isBusy(error), message: errText(error) });
  } finally {
    ticking = false;
  }
}

log('worker_started', { maxConcurrentJobs: config.maxConcurrentJobs, timeoutMs: config.jobTimeoutMs,
  testDelayMs: config.testDelayMs, version: config.version });

// Пока восстановление не удалось (например, БД занята), новых заданий не берём.
let recovered = await recoverAll();
const loop = setInterval(async () => {
  if (!recovered) recovered = await recoverAll();
  if (recovered) await tick();
}, config.pollIntervalMs);
if (recovered) await tick();

// Штатная остановка (systemctl stop): новые задания не берём, текущим даём до 10 с.
// Незаписанные итоги остаются в completion.json и будут дописаны при следующем запуске.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    clearInterval(loop);
    log('worker_stopping', { signal, running: [...running.keys()], pending: [...pending.keys()] });
    const deadline = setTimeout(() => {
      for (const child of running.values()) child.kill('SIGKILL');
    }, 10_000);
    const waitAll = setInterval(async () => {
      if (running.size > 0) return;
      clearInterval(waitAll);
      clearTimeout(deadline);
      for (const id of [...pending.keys()]) await flushCompletion(id);
      db.close();
      process.exit(0);
    }, 100);
  });
}
