import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localV8Flags } from '../scripts/local-runtime.mjs';

const preload = new URL('../scripts/local-runtime.mjs', import.meta.url).href;

test('local memory policy preserves explicit V8 settings and is idempotent', () => {
  assert.equal(localV8Flags(), '--optimize-for-size');
  assert.equal(localV8Flags('--stack-size=2048'), '--stack-size=2048 --optimize-for-size');
  for (const flag of ['--optimize-for-size', '--optimize_for_size=true', '--optimize-for-size=false',
    '--no-optimize-for-size', '--nooptimize_for_size', '--no_optimize_for_size',
    '--max-semi-space-size=8', '--max_semi_space_size 8']) {
    const input = `--stack-size=2048 ${flag}`;
    assert.equal(localV8Flags(input), input);
  }
  const once = localV8Flags('--stack-size=2048');
  assert.equal(localV8Flags(once), once);
});

test('preload records effective workerd policy and children inherit it without rewriting the manifest', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wcb-local-runtime-'));
  try {
    const manifest = join(directory, 'runtime.json');
    const env = { ...process.env, MINIFLARE_WORKERD_V8_FLAGS: '--stack-size=2048',
      MINIFLARE_WORKERD_AUTOGATES: 'existing-local-gate', WORKERD_ALL_AUTOGATES: '0',
      WCB_LOCAL_RUNTIME_MANIFEST: manifest };
    const program = `import {execFileSync} from 'node:child_process';
      const child=execFileSync(process.execPath,['--import',${JSON.stringify(preload)},'--input-type=module','--eval',
        'console.log(JSON.stringify({flags:process.env.MINIFLARE_WORKERD_V8_FLAGS,bridge:process.env.WCB_LOCAL_RUNTIME_MANIFEST??null}))'],{encoding:'utf8'});
      console.log(child.trim());`;
    const result = JSON.parse(execFileSync(process.execPath, ['--import', preload, '--input-type=module', '--eval', program], { env, encoding: 'utf8' }));
    assert.deepEqual(result, { flags: '--stack-size=2048 --optimize-for-size', bridge: null });
    const recorded = JSON.parse(readFileSync(manifest, 'utf8'));
    assert.equal(recorded.workerdV8Flags, result.flags);
    assert.equal(recorded.workerdAutogates, env.MINIFLARE_WORKERD_AUTOGATES);
    assert.equal(recorded.workerdAllAutogates, '0');
    assert.equal(recorded.node, process.version);
    assert.equal(recorded.platform, process.platform);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
