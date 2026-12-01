import { writeFileSync } from 'node:fs';

// Miniflare passes these flags to workerd, never to the Node driver.
export function localV8Flags(value = '') {
  const explicitPolicy = value.split(/\s+/).some(flag =>
    /^(?:no-?)?(?:optimize-for-size|max-semi-space-size)(?:=|$)/.test(flag.replace(/^--/, '').replaceAll('_', '-')));
  return explicitPolicy ? value : `${value} --optimize-for-size`.trim();
}

process.env.MINIFLARE_WORKERD_V8_FLAGS = localV8Flags(process.env.MINIFLARE_WORKERD_V8_FLAGS);

// Only the parent writes; forked test runners inherit the effective flags.
const manifestPath = process.env.WCB_LOCAL_RUNTIME_MANIFEST;
delete process.env.WCB_LOCAL_RUNTIME_MANIFEST;
if (manifestPath) writeFileSync(manifestPath, JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch,
  workerdV8Flags: process.env.MINIFLARE_WORKERD_V8_FLAGS,
  workerdAutogates: process.env.MINIFLARE_WORKERD_AUTOGATES ?? null,
  workerdAllAutogates: process.env.WORKERD_ALL_AUTOGATES ?? null,
}, null, 2) + '\n');
