import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Agents and the MCP server run model-chosen code paths, so they must never
 * reach upstream proxy credentials or write proxy settings: from the
 * workspace-proxies module they may use the yes/no `WorkspaceProxyGate` only.
 */

const SRC = join(__dirname, '..', '..');
const ROOTS = [join(SRC, 'modules', 'agents'), join(SRC, 'mcp')];

/** The gate is what they consume; the module only to inject it. */
const ALLOWED = new Set(['WorkspaceProxyGate']);
const MODULE_IMPORT_FILE = 'modules/agents/agents.module.ts';
const FORBIDDEN = [
  'WorkspaceProxyDispatch',
  'WorkspaceProxiesService',
  'workspace-proxy.entity',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [path]
      : [];
  });
}

const rel = (path: string) => relative(SRC, path).split(sep).join('/');

const files = ROOTS.flatMap((root) => sourceFiles(root)).map((path) => ({
  file: rel(path),
  code: readFileSync(path, 'utf8'),
}));

/** Every specifier and its bindings, for `import/export ... from '...'`. */
function staticImports(code: string): { names: string[]; from: string }[] {
  const pattern =
    /(?:import|export)\s+(?:type\s+)?([^'";]*?)\s*from\s+['"]([^'"]+)['"]/g;
  return [...code.matchAll(pattern)].map(([, clause, from]) => ({
    from,
    names: (clause.match(/\{([\s\S]*)\}/)?.[1] ?? clause)
      .split(',')
      .map(
        (name) =>
          name
            .replace(/^type\s+/, '')
            .trim()
            .split(/\s+as\s+/)[0],
      )
      .filter(Boolean),
  }));
}

describe('agents / MCP upstream proxy boundary', () => {
  it('scans the agents and MCP sources', () => {
    expect(files.some((f) => f.file.startsWith('modules/agents/'))).toBe(true);
    expect(files.some((f) => f.file.startsWith('mcp/'))).toBe(true);
  });

  it.each(FORBIDDEN)('no agents or MCP file mentions %s', (symbol) => {
    const offenders = files
      .filter(({ code }) => code.includes(symbol))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('imports nothing from workspace-proxies but WorkspaceProxyGate', () => {
    const offenders = files.flatMap(({ file, code }) => {
      const allowed =
        file === MODULE_IMPORT_FILE
          ? new Set([...ALLOWED, 'WorkspaceProxiesModule'])
          : ALLOWED;
      const bad = staticImports(code)
        .filter(({ from }) => from.includes('workspace-proxies'))
        .flatMap(({ names, from }) =>
          names.length === 0
            ? [`${file}: side-effect import of ${from}`]
            : names
                .filter((name) => !allowed.has(name))
                .map((name) => `${file}: ${name} from ${from}`),
        );
      // import '...', import('...') and require('...') bind nothing the
      // check above could read
      const dynamic = [
        ...code.matchAll(
          /(?:\bimport\s*\(?|\brequire\s*\()\s*['"`]([^'"`]*workspace-proxies[^'"`]*)['"`]/g,
        ),
      ].map(([, from]) => `${file}: unchecked import of ${from}`);
      return [...bad, ...dynamic];
    });
    expect(offenders).toEqual([]);
  });
});
