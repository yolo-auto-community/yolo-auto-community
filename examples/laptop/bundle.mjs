import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const files = ['examples/laptop/README.md', 'examples/laptop/model.mjs', 'examples/laptop/run.mjs',
  'public/worker.mjs', 'LICENSE', 'NOTICE'];
const output = join(cwd, 'dist', 'laptop-example.zip');
const temp = join(cwd, 'dist', `laptop-example-${process.pid}.zip`);
mkdirSync(join(cwd, 'dist'), { recursive: true });
try {
  // Always start a fresh archive so old entries cannot survive a rebuild.
  if (process.platform === 'win32') execFileSync('tar.exe', ['-a', '-cf', temp, ...files], { cwd });
  else execFileSync('zip', ['-q', '-X', temp, ...files], { cwd });
  renameSync(temp, output);
  console.log(output);
} finally {
  rmSync(temp, { force: true });
}
