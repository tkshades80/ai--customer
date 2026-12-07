import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  mailboxPath,
  startPreviewTrackingDemo,
} from '../tests/helpers/preview-tracking-fixture.mjs';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '14549' },
    'reject-first': { type: 'boolean' },
    'tracking-disabled': { type: 'boolean' },
    'keep-settings': { type: 'boolean' },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请选择有效的本机端口');
const preview = await startPreviewTrackingDemo({
  port,
  tracking: !values['tracking-disabled'],
  rejectFirst: values['reject-first'],
  connectionsPath: values['keep-settings']
    ? fileURLToPath(
        new URL(`../.codex-tmp/preview-tracking/connections-${port}.json`, import.meta.url),
      )
    : undefined,
});
const dir = new URL('../.codex-tmp/preview-tracking/samples/', import.meta.url);
try {
  await mkdir(dir, { recursive: true });
  for (const [name, body] of [
    ['quote-single.json', preview.samples.quote],
    ['invoice-multipage.json', preview.samples.pi],
  ])
    await writeFile(new URL(name, dir), JSON.stringify(body, null, 2) + '\n');
} catch (error) {
  await preview.close();
  throw error;
}
console.log('READY', preview.origin, preview.origin + mailboxPath, fileURLToPath(dir));
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void preview.close().then(() => process.exit(0)));
