// Остановка процессов при восстановлении: задание можно объявить прерванным
// только после подтверждённого завершения процесса. Запуск: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stopProcess, stopJobProcesses, findJobProcesses } from '../src/recovery.mjs';

// Поддельный процесс для модульных проверок: какие сигналы пришли и когда «умер».
function fakeOps({ diesOn = null, killError = null } = {}) {
  const sent = [];
  let alive = true;
  return {
    sent,
    find: () => [4242],
    isAlive: () => alive,
    kill: (pid, signal) => {
      sent.push(signal);
      if (killError) throw Object.assign(new Error(killError), { code: killError });
      if (signal === diesOn) alive = false;
    },
    sleep: async () => {},
  };
}

test('процесс, игнорирующий SIGTERM, получает SIGKILL, остановка подтверждается', async () => {
  const ops = fakeOps({ diesOn: 'SIGKILL' });
  const result = await stopProcess(4242, 'job', ops, 300);
  assert.equal(result.stopped, true);
  assert.deepEqual(ops.sent, ['SIGTERM', 'SIGKILL']);
});

test('ошибка отправки сигнала (EPERM) не игнорируется: остановка не подтверждена', async () => {
  const ops = fakeOps({ killError: 'EPERM' });
  const result = await stopJobProcesses('job', ops, 300);
  assert.equal(result.stopped, false);
  assert.match(result.reason, /EPERM/);
});

test('процесс, переживший SIGKILL, не считается остановленным', async () => {
  const ops = fakeOps({ diesOn: null });
  const result = await stopProcess(4242, 'job', ops, 300);
  assert.equal(result.stopped, false);
  assert.deepEqual(ops.sent, ['SIGTERM', 'SIGKILL']);
});

test('настоящий процесс задания находится по /proc и действительно завершается', async () => {
  const jobId = randomUUID();
  // Имитация зависшего process-job.mjs, который игнорирует SIGTERM.
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
    '/opt/filelab/process-job.mjs', `/var/lib/filelab/jobs/${jobId}`], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(signal)));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(findJobProcesses(jobId), [child.pid]);
  const result = await stopJobProcesses(jobId, undefined, 1000);
  assert.equal(result.stopped, true);
  assert.equal(await exited, 'SIGKILL');
  assert.deepEqual(findJobProcesses(jobId), []);
});
