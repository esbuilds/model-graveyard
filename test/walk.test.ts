import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundledFeed, scanPaths } from '../src/index';
import { parseGitignore } from '../src/scan';

const feed = bundledFeed();
const today = '2026-12-05';
const DEAD = 'const model = "gpt-4-turbo";\n';

function tree(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mg-walk-')));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}
function hits(root: string, options: object = {}, sub = ''): string[] {
  const report = scanPaths([join(root, sub)], feed, { today, ...options });
  // f.file is relative to the cwd, or absolute when the file is on another drive (Windows).
  // resolve() handles both; join() would glue an absolute path onto the cwd.
  return [...new Set(report.findings.map((f) => relative(root, resolve(f.file)).split(sep).join('/')))].sort();
}

describe('.gitignore', () => {
  it('skips ignored files and directories', () => {
    const root = tree({
      '.gitignore': '# build output\ngenerated/\n*.gen.ts\n/only-root.ts\nlogs/**/debug.ts\n!keep.gen.ts\nspaced.ts   \n',
      'src/app.ts': DEAD,
      'generated/client.ts': DEAD,
      'src/generated/deep.ts': DEAD,
      'src/api.gen.ts': DEAD,
      'src/keep.gen.ts': DEAD,
      'only-root.ts': DEAD,
      'src/only-root.ts': DEAD,
      'logs/a/b/debug.ts': DEAD,
      'logs/a/other.ts': DEAD,
      'spaced.ts': DEAD,
    });
    expect(hits(root)).toEqual(['logs/a/other.ts', 'src/app.ts', 'src/keep.gen.ts', 'src/only-root.ts']);
  });

  it('applies nested .gitignore files to their own directory only', () => {
    const root = tree({
      'packages/a/.gitignore': 'fixtures\nlocal.ts\n',
      'packages/a/fixtures/x.ts': DEAD,
      'packages/a/local.ts': DEAD,
      'packages/a/index.ts': DEAD,
      'packages/b/fixtures/x.ts': DEAD,
      'packages/b/local.ts': DEAD,
    });
    expect(hits(root)).toEqual(['packages/a/index.ts', 'packages/b/fixtures/x.ts', 'packages/b/local.ts']);
  });

  it('honours the repository .gitignore when scanning a subdirectory', () => {
    const root = tree({ '.git/HEAD': 'ref: refs/heads/main\n', '.gitignore': 'secrets.ts\nsrc/tmp/\n', 'src/secrets.ts': DEAD, 'src/tmp/x.ts': DEAD, 'src/app.ts': DEAD });
    expect(hits(root, {}, 'src')).toEqual(['src/app.ts']);
  });

  it('does not read .gitignore files above the scan root outside a git repo', () => {
    const root = tree({ '.gitignore': 'src/\n', 'src/app.ts': DEAD });
    expect(hits(root, {}, 'src')).toEqual(['src/app.ts']);
  });

  it('can be turned off, and a file named on the command line is always scanned', () => {
    const root = tree({ '.gitignore': 'ignored.ts\n', 'ignored.ts': DEAD, 'app.ts': DEAD });
    expect(hits(root)).toEqual(['app.ts']);
    expect(hits(root, { gitignore: false })).toEqual(['app.ts', 'ignored.ts']);
    expect(hits(root, {}, 'ignored.ts')).toEqual(['ignored.ts']);
  });

  it('survives patterns it cannot use', () => {
    const rules = parseGitignore('[\n\\#literal\n!\n/\n**\n a b \n*.log\n', '/repo');
    expect(rules.length).toBeGreaterThan(0);
    const root = tree({ '.gitignore': '[\n[z-a]\n**\\\n', 'app.ts': DEAD });
    expect(() => hits(root)).not.toThrow();
  });
});

describe('what the walk skips', () => {
  it('skips dependency, build and cache directories, lockfiles and minified files', () => {
    const minified = `var a="gpt-4-turbo";${'x=1;'.repeat(10_000)}\n`;
    const root = tree({
      'src/app.ts': DEAD,
      'node_modules/pkg/index.js': DEAD,
      '.git/hooks/x.sh': 'MODEL=gpt-4-turbo\n',
      'dist/app.js': DEAD,
      'build/app.js': DEAD,
      '.next/server/app.js': DEAD,
      '.venv/lib/site.py': 'm = "gpt-4-turbo"\n',
      'app/site-packages/openai/x.py': 'm = "gpt-4-turbo"\n',
      'package-lock.json': '{ "gpt-4-turbo": "1.0.0" }\n',
      'pnpm-lock.yaml': 'gpt-4-turbo: 1.0.0\n',
      'yarn.lock': 'gpt-4-turbo@1:\n',
      'uv.lock': 'name = "gpt-4-turbo"\n',
      'public/vendor.min.js': DEAD,
      'public/app.bundle.js': DEAD,
      'public/app.js.map': '{"sources":["gpt-4-turbo"]}',
      'public/chunk.js': minified,
      'test/__snapshots__/a.test.ts.snap': DEAD,
    });
    expect(hits(root)).toEqual(['src/app.ts']);
  });

  it('skips binary content and oversized files', () => {
    const root = tree({ 'a.json': `{"model": "gpt-4-turbo"}\u0000\u0001`, 'big.json': `{"model": "gpt-4-turbo"}\n${' '.repeat(2 * 1024 * 1024 + 10)}`, 'ok.json': '{"model": "gpt-4-turbo"}' });
    expect(hits(root)).toEqual(['ok.json']);
  });

  it('keeps a source file that has a few huge lines', () => {
    // langchainjs tests/data/computer-use-inputs.ts: three inlined screenshots in an ordinary source file.
    const blob = `  image: "${'A'.repeat(60_000)}",\n`;
    const body = Array.from({ length: 80 }, (_, i) => `  const v${i} = ${i};\n`).join('');
    const root = tree({ 'data/inputs.ts': `${body}${blob}  model_name: "gpt-4-turbo",\n${blob}${body}` });
    expect(hits(root)).toEqual(['data/inputs.ts']);
  });

  it('reports a missing path clearly', () => {
    expect(() => scanPaths(['does/not/exist'], feed)).toThrow('No such file or directory: does/not/exist');
  });

  it('gets through a few thousand files quickly', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) files[`pkg${i % 60}/src/file${i}.ts`] = `export const n${i} = ${i};\n// filler\n${i % 500 === 0 ? DEAD : ''}`;
    const root = tree(files);
    const started = performance.now();
    const report = scanPaths([root], feed, { today });
    expect(report.filesScanned).toBe(3000);
    expect(report.findings).toHaveLength(6);
    expect(performance.now() - started).toBeLessThan(5000);
    // The vitest timeout also covers writing 3,000 files, which is slow on Windows runners.
    // The 5 second budget above applies to the scan only.
  }, 60_000);
});
