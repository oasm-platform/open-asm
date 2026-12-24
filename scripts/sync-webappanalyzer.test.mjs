import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  formatCommitMessage,
  formatPrBody,
  parseArgs,
  syncCatalogue,
} from './sync-webappanalyzer.mjs';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';

let root;
let source;
let dest;

function git(...args) {
  return execFileSync('git', ['-C', source, ...args], {
    encoding: 'utf8',
  }).trim();
}

function write(relative, content) {
  const file = path.join(source, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function commit() {
  git('add', '-A');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'data',
    '--allow-empty',
  );
  return git('rev-parse', 'HEAD');
}

function sync(options = {}) {
  return syncCatalogue({ source, dest, ...options });
}

/** Every file under dest as `relative path -> content`. */
function snapshot(directory = dest) {
  if (!fs.existsSync(directory)) return {};
  const files = {};
  for (const entry of fs.readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(directory, file).replaceAll('\\', '/')] =
      fs.readFileSync(file, 'utf8');
  }
  return files;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-test-'));
  source = path.join(root, 'source');
  dest = path.join(root, 'dest');
  fs.mkdirSync(source);
  git('init', '-q', '-b', 'main');
  write('LICENSE', 'GPL-3.0\n');
  write('README.md', 'readme\n');
  write('src/categories.json', '{"1":{"name":"CMS"}}\n');
  write('src/technologies/a.json', '{\n  "Alpha": {"icon": "Alpha.svg"}\n}\n');
  write('src/technologies/_.json', '{"1C": {"icon": "1C.png"}}\n');
  write('src/images/icons/Alpha.svg', SVG);
  write('src/images/icons/1C.png', 'png');
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('syncCatalogue', () => {
  test('copies the catalogue, the license and the source commit, keeping line endings', () => {
    const sha = commit();

    const result = sync();

    assert.equal(result.changed, true);
    assert.deepEqual(Object.keys(snapshot()).sort(), [
      'LICENSE',
      'SOURCE.json',
      'categories.json',
      'images/icons/1C.png',
      'images/icons/Alpha.svg',
      'technologies/_.json',
      'technologies/a.json',
    ]);
    assert.equal(
      snapshot()['technologies/a.json'],
      '{\n  "Alpha": {"icon": "Alpha.svg"}\n}\n',
    );
    assert.deepEqual(JSON.parse(snapshot()['SOURCE.json']), {
      repository: 'https://github.com/oasm-platform/webappanalyzer',
      commit: sha,
    });
  });

  test('reports what changed and removes files that left the source', () => {
    const first = commit();
    sync();
    fs.rmSync(path.join(source, 'src/images/icons/1C.png'));
    fs.rmSync(path.join(source, 'src/technologies/_.json'));
    write(
      'src/technologies/a.json',
      '{"Alpha": {"icon": "Alpha.svg", "cats": [1]}, "Ant": {}}',
    );
    write('src/images/icons/Ant.svg', SVG);
    const second = commit();

    const result = sync();

    assert.deepEqual(result.technologies, {
      added: ['Ant'],
      removed: ['1C'],
      modified: ['Alpha'],
    });
    assert.deepEqual(result.icons, {
      added: ['Ant.svg'],
      removed: ['1C.png'],
      modified: [],
    });
    assert.equal(result.previousCommit, first);
    assert.equal(result.commit, second);
    assert.equal('images/icons/1C.png' in snapshot(), false);
  });

  test('leaves the destination untouched when only files outside the catalogue changed', () => {
    commit();
    sync();
    const before = snapshot();
    write('README.md', 'changed\n');
    commit();

    assert.equal(sync().changed, false);
    assert.deepEqual(snapshot(), before);
  });

  test('syncs a requested ref and ignores uncommitted changes', () => {
    const first = commit();
    git(
      '-c',
      'tag.gpgSign=false',
      '-c',
      'tag.forceSignAnnotated=false',
      'tag',
      '--no-sign',
      'v1',
    );
    write('src/images/icons/Later.svg', SVG);
    commit();
    write('src/images/icons/Dirty.svg', SVG);

    assert.equal(sync({ ref: 'v1' }).commit, first);
    assert.equal('images/icons/Later.svg' in snapshot(), false);
    sync();
    assert.equal('images/icons/Dirty.svg' in snapshot(), false);
  });

  const rejected = {
    'a missing technologies directory': () =>
      fs.rmSync(path.join(source, 'src/technologies'), { recursive: true }),
    'no icons': () =>
      fs.rmSync(path.join(source, 'src/images'), { recursive: true }),
    'a missing license': () => fs.rmSync(path.join(source, 'LICENSE')),
    'broken JSON': () => write('src/technologies/b.json', '{'),
    'a technology file that is not an object': () =>
      write('src/technologies/b.json', '[]'),
    'an icon reference leaving the icon directory': () =>
      write('src/technologies/b.json', '{"B":{"icon":"../x.svg"}}'),
    'an unsupported icon type': () => write('src/images/icons/x.html', 'x'),
    'a nested icon directory': () => write('src/images/icons/sub/x.svg', SVG),
    'an SVG with a script': () =>
      write('src/images/icons/x.svg', '<svg><SCRIPT>a()</SCRIPT></svg>'),
    'an SVG with a prefixed script': () =>
      write('src/images/icons/x.svg', '<svg><s:script>a()</s:script></svg>'),
    'an SVG with an event handler': () =>
      write('src/images/icons/x.svg', '<svg onload="a()"/>'),
    'an SVG with a javascript link': () =>
      write('src/images/icons/x.svg', '<svg><a href=" javascript:a()"/></svg>'),
    'an SVG with an encoded javascript link': () =>
      write(
        'src/images/icons/x.svg',
        '<svg><a xlink:href="&#106;ava&#x73;cript:a()"/></svg>',
      ),
    'a symlink': () => {
      const blob = execFileSync(
        'git',
        ['-C', source, 'hash-object', '-w', '--stdin'],
        {
          input: '../../../LICENSE',
          encoding: 'utf8',
        },
      ).trim();
      git(
        'update-index',
        '--add',
        '--cacheinfo',
        `120000,${blob},src/images/icons/link.svg`,
      );
    },
  };

  for (const [name, breakSource] of Object.entries(rejected)) {
    test(`rejects ${name} and keeps the destination`, () => {
      commit();
      sync();
      const before = snapshot();
      breakSource();
      if (name === 'a symlink') {
        git(
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.com',
          '-c',
          'commit.gpgSign=false',
          'commit',
          '-qm',
          'link',
        );
      } else {
        commit();
      }

      assert.throws(() => sync(), { name: 'CatalogueError' });
      assert.deepEqual(snapshot(), before);
    });
  }

  test('accepts SVG text that only mentions scripts and handlers', () => {
    write(
      'src/images/icons/x.svg',
      '<svg><title>JavaScript onload= description</title></svg>',
    );
    commit();

    assert.equal(sync().changed, true);
  });

  test('refuses a ref that looks like a git option', () => {
    commit();

    assert.throws(() => sync({ ref: '--upload-pack=x' }), {
      name: 'CatalogueError',
    });
  });
});

describe('replacing the destination on a locked file system', () => {
  const locked = () =>
    Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
  const rename = fs.renameSync;

  test('retries a rename that fails for a moment', (t) => {
    commit();
    let failures = 2;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (failures-- > 0) throw locked();
      rename(from, to);
    });

    assert.equal(sync().changed, true);
    assert.equal('SOURCE.json' in snapshot(), true);
  });

  test('keeps the destination and leaves no staging directory when it stays locked', (t) => {
    commit();
    sync();
    const before = snapshot();
    write('src/images/icons/New.svg', SVG);
    commit();
    t.mock.method(fs, 'renameSync', () => {
      throw locked();
    });

    assert.throws(() => sync(), {
      name: 'CatalogueError',
      message: /close the programs/,
    });
    assert.deepEqual(snapshot(), before);
    assert.equal(fs.existsSync(`${dest}.new`), false);
  });
});

describe('command line', () => {
  test('parses every option', () => {
    assert.deepEqual(
      parseArgs(['--ref', 'v1', '--source', '../x', '--report', 'out']),
      {
        ref: 'v1',
        source: '../x',
        report: 'out',
      },
    );
  });

  test('rejects unknown options and missing values', () => {
    assert.throws(() => parseArgs(['--nope']), { name: 'CatalogueError' });
    assert.throws(() => parseArgs(['--ref']), { name: 'CatalogueError' });
  });

  const result = {
    previousCommit: 'a'.repeat(40),
    commit: 'b'.repeat(40),
    technologies: { added: ['New'], removed: [], modified: ['Old', 'Older'] },
    icons: { added: [], removed: ['x.svg'], modified: [] },
  };

  test('formats a conventional commit message', () => {
    assert.equal(
      formatCommitMessage(result),
      [
        'chore(technology): sync webappanalyzer catalogue to bbbbbbb',
        '',
        'Source: https://github.com/oasm-platform/webappanalyzer',
        'Commit: aaaaaaa -> bbbbbbb',
        'Compare: https://github.com/oasm-platform/webappanalyzer/compare/aaaaaaa...bbbbbbb',
        '',
        'Technologies: +1 -0 ~2',
        'Icons: +0 -1 ~0',
        '',
      ].join('\n'),
    );
  });

  test('lists at most 50 technology names, escaped, in the pull request body', () => {
    const added = [
      '@user `x` #1',
      ...Array.from({ length: 59 }, (_, i) => `T${i}`),
    ];

    const body = formatPrBody({
      ...result,
      technologies: { added, removed: [], modified: [] },
    });

    assert.match(body, /- `@user 'x' #1`/);
    assert.match(body, /and 10 more/);
    assert.equal(body.includes('T58'), false);
  });
});
