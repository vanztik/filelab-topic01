// Поиск и остановка дочерних процессов, оставшихся от упавшего обработчика.
// Задание можно объявлять прерванным только после того, как ВСЕ его процессы
// действительно завершились. Если остановить процесс не удалось, это ошибка:
// задание остаётся running, а попытка повторяется позже.
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const STEP_MS = 100;

// Процессы process-job.mjs, в аргументах которых есть номер этого задания.
// Ищем по /proc, а не только по сохранённому PID: PID мог не успеть записаться
// в БД, а старый PID мог достаться постороннему процессу.
export function findJobProcesses(jobId) {
  const found = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    const pid = Number(name);
    if (isJobProcessAlive(pid, jobId)) found.push(pid);
  }
  return found;
}

// Жив ли процесс pid и является ли он обработкой задания jobId.
// Зомби (состояние Z) уже завершился и только ждёт, пока его заберёт родитель.
export function isJobProcessAlive(pid, jobId) {
  let cmdline;
  let stat;
  try {
    cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false; // процесса нет
    throw error; // нет прав читать /proc — состояние неизвестно, это ошибка
  }
  const args = cmdline.split('\0');
  const ours = args.some((a) => a.endsWith('process-job.mjs')) && args.some((a) => a.includes(jobId));
  if (!ours) return false;
  const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  return state !== 'Z';
}

const defaultOps = {
  find: findJobProcesses,
  isAlive: isJobProcessAlive,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: delay,
};

// Остановить один процесс: SIGTERM, ждать, затем SIGKILL, ждать.
// Возвращает { stopped: true } или { stopped: false, reason }.
export async function stopProcess(pid, jobId, ops = defaultOps, waitMs = 5000) {
  try {
    return await stopProcessUnsafe(pid, jobId, ops, waitMs);
  } catch (error) {
    // Например, нет прав читать /proc: подтвердить остановку нельзя.
    return { stopped: false, reason: `проверка процесса: ${error.code || error.message}` };
  }
}

async function stopProcessUnsafe(pid, jobId, ops, waitMs) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!ops.isAlive(pid, jobId)) return { stopped: true };
    try {
      ops.kill(pid, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return { stopped: true }; // уже завершился
      return { stopped: false, reason: `${signal}: ${error.code || error.message}` };
    }
    for (let waited = 0; waited < waitMs; waited += STEP_MS) {
      await ops.sleep(STEP_MS);
      if (!ops.isAlive(pid, jobId)) return { stopped: true };
    }
  }
  return { stopped: false, reason: 'процесс жив после SIGKILL' };
}

// Остановить все процессы задания. stopped: true — только если не осталось ни одного.
export async function stopJobProcesses(jobId, ops = defaultOps, waitMs = 5000) {
  let pids;
  try {
    pids = ops.find(jobId);
  } catch (error) {
    return { stopped: false, pids: [], reason: `поиск процессов: ${error.code || error.message}` };
  }
  for (const pid of pids) {
    const result = await stopProcess(pid, jobId, ops, waitMs);
    if (!result.stopped) return { stopped: false, pids, reason: `PID ${pid}: ${result.reason}` };
  }
  return { stopped: true, pids };
}
