// Итог задания, который ещё не удалось записать в БД.
// Обработчик сначала кладёт итог в файл jobs/<id>/completion.json и только потом
// пытается обновить БД. Если БД занята дольше busy_timeout, файл остаётся,
// а запись повторяется на следующих тиках и после перезапуска обработчика.
import { writeFile, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { jobDir } from './config.mjs';

const fileOf = (id) => path.join(jobDir(id), 'completion.json');

// Ошибки "БД занята": SQLITE_BUSY (5) и SQLITE_LOCKED (6).
export function isBusy(error) {
  return error?.errcode === 5 || error?.errcode === 6 || /database is (locked|busy)/i.test(String(error?.message));
}

export async function saveCompletion(id, outcome) {
  const tmp = `${fileOf(id)}.tmp`;
  await writeFile(tmp, JSON.stringify(outcome) + '\n', { flush: true });
  await rename(tmp, fileOf(id)); // файл появляется целиком или не появляется
}

export async function loadCompletion(id) {
  try {
    return JSON.parse(await readFile(fileOf(id), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function removeCompletion(id) {
  await rm(fileOf(id), { force: true });
}

// Записать итог в БД. Меняется только задание, которое всё ещё running,
// поэтому повторная запись того же итога безопасна.
export function applyCompletion(db, id, outcome) {
  if (outcome.state === 'succeeded') {
    return db.prepare(`UPDATE jobs SET state = 'succeeded', finished_at = ?, results = ?, summary = ?,
                         error_code = NULL, error_message = NULL
                       WHERE id = ? AND state = 'running'`)
      .run(outcome.finishedAt, JSON.stringify(outcome.results), JSON.stringify(outcome.summary ?? null), id).changes;
  }
  return db.prepare(`UPDATE jobs SET state = 'failed', finished_at = ?, error_code = ?, error_message = ?
                     WHERE id = ? AND state = 'running'`)
    .run(outcome.finishedAt, outcome.errorCode, outcome.errorMessage, id).changes;
}
