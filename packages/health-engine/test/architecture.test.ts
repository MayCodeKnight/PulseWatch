import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const sources = new URL('../src/', import.meta.url);

describe('the engine stays independent', () => {
  it('imports only Node itself, its IP library and its own files', () => {
    const files = readdirSync(sources).filter((name) => name.endsWith('.ts'));
    assert.ok(files.length >= 10);
    for (const file of files) {
      const code = readFileSync(new URL(file, sources), 'utf8');
      for (const [, specifier] of code.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)) {
        assert.match(specifier!, /^(node:|ipaddr\.js$|\.\/)/, `${file} imports "${specifier}"`);
      }
    }
  });

  it('declares no other runtime dependency (no Express, BullMQ, Redis or Prisma)', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.deepEqual(Object.keys(manifest.dependencies), ['ipaddr.js']);
  });
});
