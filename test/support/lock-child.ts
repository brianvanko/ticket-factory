// Run by test/lock.test.ts as a separate process: try to take the workspace lock at an agreed moment, report, hold, let go.
import { acquireServiceLock } from '../../src/service/lock.js';

const [dir, holdMs, goAt] = process.argv.slice(2) as [string, string, string];
while (Date.now() < Number(goAt)) {
  // spin until the agreed moment so two children really contend
}
try {
  const release = acquireServiceLock(dir);
  console.log('ACQUIRED');
  setTimeout(() => {
    release();
    process.exit(0);
  }, Number(holdMs));
} catch {
  console.log('REFUSED');
  process.exit(0);
}
