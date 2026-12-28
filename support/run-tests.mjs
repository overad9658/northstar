import { spawnSync } from 'node:child_process';

// PostgreSQL tests share a database. A backup restore in one file can undo
// another file's writes, even between closing and reopening its connection.
const options = process.env.TEST_DATABASE_URL ? ['--test-concurrency=1'] : [];
const result = spawnSync(process.execPath, ['--test', ...options, ...process.argv.slice(2), 'tests/*.test.mjs'], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
