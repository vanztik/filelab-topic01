// Испытание: удержать блокировку записи SQLite на заданное число секунд,
// как это делает долгая чужая транзакция. Запускать, когда службы работают:
//   sudo node scripts/hold-db-lock.mjs /var/lib/filelab/filelab.db 10
import { DatabaseSync } from 'node:sqlite';

const [file, seconds = '10'] = process.argv.slice(2);
if (!file) {
  console.error('Укажите путь к БД и число секунд');
  process.exit(1);
}
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('BEGIN IMMEDIATE');
console.log(`${new Date().toISOString()} блокировка взята на ${seconds} с`);
setTimeout(() => {
  db.exec('COMMIT');
  db.close();
  console.log(`${new Date().toISOString()} блокировка снята`);
}, Number(seconds) * 1000);
