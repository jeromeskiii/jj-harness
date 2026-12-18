// Mandatory live smoke before release (K3). Fails closed if no API key is configured.
// Usage: JJH_API_KEY=... node scripts/smoke.mjs   (or OPENAI_API_KEY / JJH_BASE_URL / JJH_MODEL)
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(process.execPath, [join(root, 'src/cli/main.mjs'), 'smoke', '--json'], {
  cwd: root,
  encoding: 'utf8',
});
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
process.exit(result.status ?? 1);
