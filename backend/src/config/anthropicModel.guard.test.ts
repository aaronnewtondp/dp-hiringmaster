import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// GUARD: no non-test file under backend/src or backend/api may contain a raw Anthropic model id. They all go through
// config/anthropicModel.ts, so the next model retirement (claude-sonnet-4-5 went on 2026-11-30 and silently stopped all
// scoring) is a one-line change instead of a hunt.

const BACKEND = path.resolve(__dirname, '..', '..');
const ROOTS = [path.join(BACKEND, 'src'), path.join(BACKEND, 'api')];
const MODULE = path.join(BACKEND, 'src', 'config', 'anthropicModel.ts');

/** `claude-<family>-<digit>` (claude-sonnet-4-6, claude-opus-5, claude-haiku-4-5-2025...) and the old `claude-<digit>` forms (claude-3-5-sonnet). */
export const MODEL_ID = /\bclaude-(?:[a-z]+-)?\d/i;

const isTest = (f: string) => /\.test\.tsx?$/.test(f);

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs|json)$/.test(name)) out.push(full);
  }
  return out;
}

/** Offending `file:line` entries for these (path, text) pairs. */
function offenders(files: Array<{ file: string; text: string }>): string[] {
  const hits: string[] = [];
  for (const { file, text } of files) {
    if (file === MODULE || isTest(file)) continue;
    text.split('\n').forEach((line, i) => { if (MODEL_ID.test(line)) hits.push(`${path.relative(BACKEND, file)}:${i + 1}: ${line.trim().slice(0, 120)}`); });
  }
  return hits;
}

describe('no raw model id outside config/anthropicModel.ts', () => {
  it('the pattern recognises ids of every shape in use', () => {
    for (const s of ["'claude-sonnet-4-5'", 'claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-haiku-4-5-20251001', 'claude-opus-5', 'claude-3-5-sonnet-20241022', 'claude-fable-1']) {
      expect(MODEL_ID.test(s), s).toBe(true);
    }
    for (const s of ['claude-code', 'Claude Code', 'claude.ai', 'claude-test-model', 'claude-changed-later']) expect(MODEL_ID.test(s), s).toBe(false);
  });

  it('POSITIVE CONTROL: a planted literal in a non-test file is detected, and in a test file or the config module is not', () => {
    const planted = "const MODEL = process.env.X || 'claude-sonnet-4-5';\n";
    expect(offenders([{ file: path.join(BACKEND, 'src', 'services', 'planted.ts'), text: planted }])).toHaveLength(1);
    expect(offenders([{ file: path.join(BACKEND, 'api', 'planted.ts'), text: planted }])).toHaveLength(1);
    expect(offenders([{ file: path.join(BACKEND, 'src', 'services', 'planted.test.ts'), text: planted }])).toHaveLength(0);
    expect(offenders([{ file: MODULE, text: planted }])).toHaveLength(0);
  });

  it('the scan really reads files (it finds the config module and the services that import it)', () => {
    const files = ROOTS.flatMap(r => walk(r));
    expect(files).toContain(MODULE);
    expect(files.some(f => f.endsWith(path.join('services', 'resumeIQ.ts')))).toBe(true);
    expect(files.length).toBeGreaterThan(100);
  });

  it('backend/src and backend/api contain none', () => {
    const files = ROOTS.flatMap(r => walk(r)).map(file => ({ file, text: readFileSync(file, 'utf8') }));
    expect(offenders(files)).toEqual([]);
  });
});
