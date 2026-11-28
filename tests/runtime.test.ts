// Production (src/start-render.ts) runs the TypeScript sources with plain Node and its built-in
// type stripping, without a loader. This guards against syntax that stripping cannot handle
// (parameter properties, enums, namespaces) creeping back into src/.

import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('production runtime', () => {
  it('every source module loads under plain Node (type stripping, no TypeScript loader)', () => {
    const script = `
      const { readdirSync } = await import('node:fs');
      const files = readdirSync('src', { recursive: true }).filter((f) => f.endsWith('.ts') && !f.startsWith('scripts/') && !f.includes('mcp-stdio') && f !== 'start-render.ts');
      const failures = [];
      for (const f of files) { try { await import(new URL('src/' + f, 'file://' + process.cwd() + '/').href); } catch (e) { failures.push(f + ': ' + String(e.message).split('\\n')[0]); } }
      console.log(JSON.stringify({ count: files.length, failures }));
      process.exit(0);`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, NODE_ENV: 'test', NODE_OPTIONS: '', DATABASE_URL: 'postgresql://x:y@127.0.0.1:1/x' },
      encoding: 'utf8',
    });
    const result = JSON.parse(out.trim().split('\n').at(-1)!) as { count: number; failures: string[] };
    expect(result.failures).toEqual([]);
    expect(result.count).toBeGreaterThan(50);
  });
});
