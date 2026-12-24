#!/usr/bin/env node
// Sync the webappanalyzer catalogue (technologies, categories, icons) into
// core-api/resources/webappanalyzer, so core-api never fetches it at runtime.
//
//   task sync:catalogue                                 # main of the OASM fork
//   task sync:catalogue -- --ref <branch|tag|full sha>
//   task sync:catalogue -- --source ../webappanalyzer   # local clone, no network
//
// Only committed data is read (the source is fetched with git, also when it is a
// local clone). The script validates everything before it replaces the
// destination, and never commits or pushes.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = 'https://github.com/oasm-platform/webappanalyzer';
const DESTINATION = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../core-api/resources/webappanalyzer',
);
const ICON_EXTENSIONS = new Set(['.svg', '.png', '.jpg', '.jpeg']);
const MAX_NAMES = 50;

class CatalogueError extends Error {
  name = 'CatalogueError';
}

function git(directory, ...args) {
  try {
    return execFileSync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    throw new CatalogueError(
      `git ${args[0]} failed: ${error.stderr?.trim() || error.message}`,
    );
  }
}

/** Shallow checkout of `ref`, byte for byte (no line ending conversion). Returns the commit. */
function checkout(source, ref, directory) {
  if (ref.startsWith('-')) throw new CatalogueError(`invalid ref: ${ref}`);
  const repository = fs.existsSync(source) ? path.resolve(source) : source;
  git(directory, 'init', '-q');
  git(directory, 'config', 'core.autocrlf', 'false');
  git(directory, 'config', 'core.longpaths', 'true');
  git(
    directory,
    'fetch',
    '-q',
    '--depth',
    '1',
    '--no-tags',
    '--',
    repository,
    ref,
  );
  // Checked from the tree: on Windows git writes a symlink as a plain file.
  const links = git(
    directory,
    'ls-tree',
    '-r',
    'FETCH_HEAD',
    '--',
    'src',
    'LICENSE',
  )
    .split('\n')
    .filter((line) => line.startsWith('120000'));
  if (links.length)
    throw new CatalogueError(
      `symlinks are not allowed: ${links[0].split('\t')[1]}`,
    );
  git(directory, 'checkout', '-q', 'FETCH_HEAD');
  return git(directory, 'rev-parse', 'HEAD').trim();
}

function parseObject(name, content) {
  let value;
  try {
    value = JSON.parse(content.toString('utf8'));
  } catch (error) {
    throw new CatalogueError(`${name} is not valid JSON: ${error.message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CatalogueError(`${name} is not a JSON object`);
  }
  return value;
}

/** Numeric character references decoded, so `&#106;avascript:` cannot slip through. */
function decodeReferences(text) {
  return text.replace(/&#(x[0-9a-f]+|\d+);/gi, (match, code) => {
    const point = Number(code[0].toLowerCase() === 'x' ? `0${code}` : code);
    return point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

function checkSvg(name, content) {
  const svg = content.toString('utf8');
  const tags = svg.match(/<[^!?/](?:"[^"]*"|'[^']*'|[^'">])*>/g) ?? [];
  if (/<(?:[\w.-]+:)?script[\s/>]/i.test(svg))
    throw new CatalogueError(`${name} contains a script`);
  for (const tag of tags) {
    // Quoted values are blanked so text inside them is not read as an attribute.
    if (/[\s/"']on[a-z]+\s*=/i.test(tag.replace(/"[^"]*"|'[^']*'/g, '""'))) {
      throw new CatalogueError(`${name} contains an event handler`);
    }
    if (
      /href\s*=\s*["']?\s*javascript:/i.test(
        decodeReferences(tag).replace(/[\t\r\n]/g, ''),
      )
    ) {
      throw new CatalogueError(`${name} contains a javascript: link`);
    }
  }
}

function listFiles(directory) {
  if (!fs.existsSync(directory))
    throw new CatalogueError(`missing directory: ${path.basename(directory)}`);
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const nested = entries.find((entry) => !entry.isFile());
  if (nested) throw new CatalogueError(`not a regular file: ${nested.name}`);
  if (!entries.length)
    throw new CatalogueError(`empty directory: ${path.basename(directory)}`);
  return entries.map((entry) => entry.name).sort();
}

/** Validate the checked out repository and return `relative path -> content`. */
function readCatalogue(root) {
  const files = new Map();
  const read = (from, to) => {
    const file = path.join(root, from);
    if (!fs.existsSync(file)) throw new CatalogueError(`missing file: ${from}`);
    const content = fs.readFileSync(file);
    files.set(to, content);
    return content;
  };

  read('LICENSE', 'LICENSE');
  parseObject(
    'categories.json',
    read('src/categories.json', 'categories.json'),
  );

  for (const name of listFiles(path.join(root, 'src/technologies'))) {
    if (!name.endsWith('.json'))
      throw new CatalogueError(`unexpected technology file: ${name}`);
    const technologies = parseObject(
      name,
      read(`src/technologies/${name}`, `technologies/${name}`),
    );
    for (const [technology, data] of Object.entries(technologies)) {
      const icon = data?.icon;
      if (
        icon !== undefined &&
        (typeof icon !== 'string' || /[/\\]|\.\./.test(icon))
      ) {
        throw new CatalogueError(`invalid icon name in ${technology}`);
      }
    }
  }

  const names = new Set();
  for (const name of listFiles(path.join(root, 'src/images/icons'))) {
    const extension = path.extname(name).toLowerCase();
    if (!ICON_EXTENSIONS.has(extension))
      throw new CatalogueError(`unsupported icon type: ${name}`);
    // Windows and macOS would keep only one of two names differing in case.
    if (names.has(name.toLowerCase()))
      throw new CatalogueError(`duplicate icon name: ${name}`);
    names.add(name.toLowerCase());
    const content = read(`src/images/icons/${name}`, `images/icons/${name}`);
    if (extension === '.svg') checkSvg(name, content);
  }
  return files;
}

function readExisting(directory) {
  const files = new Map();
  if (!fs.existsSync(directory)) return files;
  for (const entry of fs.readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files.set(
      path.relative(directory, file).replaceAll('\\', '/'),
      fs.readFileSync(file),
    );
  }
  return files;
}

function diff(before, after, equal) {
  return {
    added: [...after.keys()].filter((key) => !before.has(key)).sort(),
    removed: [...before.keys()].filter((key) => !after.has(key)).sort(),
    modified: [...after.keys()]
      .filter(
        (key) => before.has(key) && !equal(before.get(key), after.get(key)),
      )
      .sort(),
  };
}

function technologiesOf(files) {
  const technologies = new Map();
  for (const [name, content] of files) {
    if (!name.startsWith('technologies/')) continue;
    for (const [technology, data] of Object.entries(
      parseObject(name, content),
    )) {
      technologies.set(technology, JSON.stringify(data));
    }
  }
  return technologies;
}

function iconsOf(files) {
  const prefix = 'images/icons/';
  return new Map(
    [...files]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, content]) => [name.slice(prefix.length), content]),
  );
}

/** Antivirus and file watchers briefly lock freshly written files on Windows. */
function rename(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      if (attempt === 10) {
        throw new CatalogueError(
          `cannot rename ${from} (${error.code}): close the programs using it and retry`,
        );
      }
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        attempt * 100,
      );
    }
  }
}

/** Write next to the destination first, so a failure never leaves it half replaced. */
function replaceDirectory(destination, files) {
  const staging = `${destination}.new`;
  const previous = `${destination}.old`;
  const remove = (directory) =>
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  remove(staging);
  remove(previous);
  try {
    for (const [name, content] of files) {
      const file = path.join(staging, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    if (fs.existsSync(destination)) rename(destination, previous);
    try {
      rename(staging, destination);
    } catch (error) {
      if (fs.existsSync(previous)) rename(previous, destination);
      throw error;
    }
  } finally {
    remove(staging);
  }
  remove(previous);
}

export function syncCatalogue({
  source = REPOSITORY,
  ref = 'main',
  dest = DESTINATION,
} = {}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'webappanalyzer-'));
  try {
    const commit = checkout(source, ref, temporary);
    const next = readCatalogue(temporary);
    const current = readExisting(dest);
    const record = current.get('SOURCE.json');
    const previousCommit = record
      ? parseObject('SOURCE.json', record).commit
      : undefined;
    current.delete('SOURCE.json');

    const same =
      previousCommit !== undefined &&
      current.size === next.size &&
      [...next].every(([name, content]) => current.get(name)?.equals(content));
    const result = {
      changed: !same,
      previousCommit,
      commit,
      technologies: diff(
        technologiesOf(current),
        technologiesOf(next),
        (a, b) => a === b,
      ),
      icons: diff(iconsOf(current), iconsOf(next), (a, b) => a.equals(b)),
    };
    if (result.changed) {
      const sourceRecord = `${JSON.stringify({ repository: REPOSITORY, commit }, null, 2)}\n`;
      replaceDirectory(
        dest,
        new Map([...next, ['SOURCE.json', Buffer.from(sourceRecord)]]),
      );
    }
    return result;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
}

const short = (commit) => commit.slice(0, 7);
const counts = ({ added, removed, modified }) =>
  `+${added.length} -${removed.length} ~${modified.length}`;

export function formatCommitMessage({
  previousCommit,
  commit,
  technologies,
  icons,
}) {
  return [
    `chore(technology): sync webappanalyzer catalogue to ${short(commit)}`,
    '',
    `Source: ${REPOSITORY}`,
    `Commit: ${previousCommit ? short(previousCommit) : 'none'} -> ${short(commit)}`,
    ...(previousCommit
      ? [
          `Compare: ${REPOSITORY}/compare/${short(previousCommit)}...${short(commit)}`,
        ]
      : []),
    '',
    `Technologies: ${counts(technologies)}`,
    `Icons: ${counts(icons)}`,
    '',
  ].join('\n');
}

export function formatPrBody(result) {
  // Names come from outside: a code span stops @mentions and #references.
  const list = (title, names) => {
    if (!names.length) return [];
    const shown = names
      .slice(0, MAX_NAMES)
      .map((name) => `- \`${name.replace(/[`\r\n]/g, "'")}\``);
    const rest = names.length - MAX_NAMES;
    return [
      '',
      `### ${title} (${names.length})`,
      '',
      ...shown,
      ...(rest > 0 ? ['', `...and ${rest} more.`] : []),
    ];
  };
  const [, , ...details] = formatCommitMessage(result).trimEnd().split('\n');
  return [
    ...details.map((line) => (line ? `${line}  ` : line)),
    ...list('Added technologies', result.technologies.added),
    ...list('Removed technologies', result.technologies.removed),
    '',
  ].join('\n');
}

export function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i].replace(/^--/, '');
    if (
      !args[i].startsWith('--') ||
      !['ref', 'source', 'report'].includes(name)
    ) {
      throw new CatalogueError(
        `unknown option: ${args[i]} (use --ref, --source or --report)`,
      );
    }
    if (!args[i + 1]) throw new CatalogueError(`${args[i]} needs a value`);
    options[name] = args[i + 1];
  }
  return options;
}

function main() {
  const { report, ...options } = parseArgs(process.argv.slice(2));
  const result = syncCatalogue(options);
  if (!result.changed) {
    console.log(
      `Catalogue already up to date (source commit ${short(result.commit)}).`,
    );
    return;
  }
  const message = formatCommitMessage(result);
  console.log(`Catalogue updated. Suggested commit message:\n\n${message}`);
  if (report) {
    fs.mkdirSync(report, { recursive: true });
    fs.writeFileSync(path.join(report, 'commit-message.txt'), message);
    fs.writeFileSync(path.join(report, 'pr-body.md'), formatPrBody(result));
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (error) {
    console.error(
      error.name === 'CatalogueError' ? `Sync failed: ${error.message}` : error,
    );
    process.exitCode = 1;
  }
}
