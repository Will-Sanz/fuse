import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, posix } from 'node:path';
import { Node, Project, SyntaxKind, ts, type SourceFile } from 'ts-morph';
import { InputError } from './engine';
import { commit, git, root } from './git';

/**
 * Deterministic repository map.
 *
 * Reads TypeScript sources from a pinned commit (never the working tree), parses them in an
 * in-memory project, and returns files, import edges, cross-file calls and structural metrics.
 * Nothing in the repository is executed, nothing is sent over the network, and the same commit
 * always produces the same map. AI labels, if any, are layered on later and never add edges.
 */

export const MAP_VERSION = 5;
export const mapLimits = {
  files: 2000,
  fileBytes: 100_000,
  totalBytes: 20_000_000,
  ms: 30_000,
};

export type EdgeKind = 'value' | 'type' | 'dynamic' | 'reexport' | 'require';
export interface MapFile {
  path: string;
  oid: string;
  bytes: number;
  test: boolean;
  exports: string[];
  functions: string[];
  /**
   * A short hash of each top-level function's source, to tell which functions a change touched.
   * Top-level code outside functions (route registrations, setup) is hashed as MODULE.
   */
  functionHashes: Record<string, string>;
  /** Shared data each top-level function reads or writes: `db:<model>` (Prisma) and `env:<NAME>`. */
  functionData: Record<string, string[]>;
  /** Every top-level declared name: functions, classes, interfaces, types, enums and variables. */
  declarations: string[];
  /** Invisible or bidirectional Unicode outside a leading BOM. A finding in its own right. */
  hiddenUnicode: boolean;
  /** Why this file must never be sent to an AI provider, if anything. */
  aiExcluded?: string;
}
export interface MapEdge {
  from: string;
  to: string;
  kinds: EdgeKind[];
}
export interface CallEdge {
  from: string; // path#function
  to: string; // path#function
  crossFile: boolean;
}
export interface Route {
  method: string;
  /** The path as written where the route is registered, before any mount prefix. */
  path: string;
  file: string;
  line: number;
  /** The router or app it is registered on, as `path#name`. */
  router: string;
  /** Functions the route runs, in order (middleware, then the handler), as `path#name`. */
  handlers: string[];
  /** The handler is written inline; its body's calls are in handlers. */
  inline?: true;
  /** Hash of the registration's source, to tell when a side edits the route itself. */
  hash: string;
}
export interface Mount {
  file: string;
  prefix: string;
  /** The router mounting (`path#name`) and the router mounted. */
  router: string;
  target: string;
}
export interface FileMetrics {
  fanIn: number;
  fanOut: number;
  rank: number;
}
export interface RepoMap {
  version: number;
  commit: string;
  files: MapFile[];
  edges: MapEdge[];
  externals: { name: string; importers: string[] }[];
  unresolved: { from: string; specifier: string }[];
  /** Imports of tracked files the map does not analyze (styles, assets, JS without allowJs). */
  notAnalyzed: { from: string; specifier: string; target: string }[];
  calls: CallEdge[];
  /** HTTP routes registered in code, as written in their own file (prefixes come from mounts). */
  routes: Route[];
  /** `x.use('/prefix', router)` where the router comes from another file. */
  mounts: Mount[];
  /** Hash of each data model declared outside TypeScript (Prisma schema), as `db:<model>`. */
  dataModels: Record<string, string>;
  /** Models each model relates to, so a schema change reaches queries on related models. */
  dataRelations: Record<string, string[]>;
  folders: { path: string; files: string[] }[];
  metrics: Record<string, FileMetrics>;
  cycles: string[][];
  entryPoints: string[];
  skipped: { path: string; reason: string }[];
  warnings: string[];
}

const SOURCE = /\.(ts|tsx|mts|cts)$/;
const SCRIPT = /\.(js|jsx|mjs|cjs)$/;
const SKIP_DIR = /^(node_modules|dist|build|out|coverage|vendor|\.next|\.turbo|\.git)$/;
const SECRET_PATH =
  /(^|\/)(\.env[^/]*|\.npmrc|id_rsa[^/]*|credentials?[^/]*|secrets?[^/]*)$|\.(pem|key|p12|pfx)$/i;
// Known token formats and credential-shaped assignments. A file that matches is never sent to AI.
const SECRET_TOKENS = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"`]+:[^\s@/'"`]+@/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:password|passwd|secret|token|api_?key|access_?key|private_?key|client_?secret)['"]?\s*[:=]\s*['"`][^'"`\s]{8,}['"`]/i,
];
export const looksSecret = (text: string) => SECRET_TOKENS.some((r) => r.test(text));
/** Replace token-shaped text and long high-entropy string literals before anything leaves the machine. */
export function redactSecrets(text: string) {
  let out = text;
  for (const r of SECRET_TOKENS)
    out = out.replace(
      new RegExp(r.source, r.flags.includes('g') ? r.flags : r.flags + 'g'),
      '[redacted]',
    );
  return out.replace(/(['"`])([A-Za-z0-9+/=_-]{32,})\1/g, (whole, quote: string, body: string) =>
    entropy(body) > 4.2 ? `${quote}[redacted]${quote}` : whole,
  );
}
function entropy(text: string) {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.values()].reduce(
    (sum, n) => sum - (n / text.length) * Math.log2(n / text.length),
    0,
  );
}
// Invisible characters that can hide instructions or change how code reads: zero-width space, bidi
// marks and controls, word joiners (not ZWJ/ZWNJ, which emoji and many scripts need), soft hyphen, Mongolian vowel separator, Hangul filler, variation selectors,
// BOM (when not leading) and Unicode tag characters.
export const HIDDEN_SOURCE =
  '[\\u00AD\\u061C\\u180E\\u200B\\u200E\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\u3164\\uFEFF]|[\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}]';
const HIDDEN = new RegExp(HIDDEN_SOURCE, 'u');
/** Stripped before anything is sent to AI: the flagged set plus joiners and emoji variation selectors. */
export const STRIP_SOURCE = `${HIDDEN_SOURCE}|[\\u200C\\u200D\\uFE00-\\uFE0F]`;
const CONTROL = /[\u0000-\u001F\u007F]/;
const ROOT = '/repo';
const at = (path: string) => `${ROOT}/${path}`;
const rel = (abs: string) => (abs.startsWith(`${ROOT}/`) ? abs.slice(ROOT.length + 1) : null);
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Entry {
  path: string;
  mode: string;
  oid: string;
  size: number;
}
function run(repo: string, args: string[], input: string | undefined, maxBuffer: number) {
  try {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', repo, ...args], {
      input,
      maxBuffer,
      timeout: 20000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new InputError(
      code === 'ENOBUFS'
        ? 'Git: the repository is too large to map.'
        : code === 'ETIMEDOUT'
          ? 'Git: reading the repository timed out.'
          : 'Git: unable to read the repository for the map.',
    );
  }
}
function listTree(repo: string, sha: string): Entry[] {
  return run(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', sha], undefined, 256_000_000)
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((row) => {
      const tab = row.indexOf('\t');
      const [mode, , oid, size] = row.slice(0, tab).trim().split(/\s+/);
      return { path: row.slice(tab + 1), mode, oid, size: Number(size) || 0 };
    });
}
export function readBlobs(repo: string, oids: string[]) {
  const out = new Map<string, string>();
  if (!oids.length) return out;
  const data = run(
    repo,
    ['cat-file', '--batch'],
    oids.join('\n') + '\n',
    mapLimits.totalBytes + oids.length * 128 + 1024,
  );
  let offset = 0;
  while (offset < data.length) {
    const newline = data.indexOf(0x0a, offset);
    const [oid, type, size] = data.subarray(offset, newline).toString('utf8').split(' ');
    const length = Number(size);
    if (type !== 'blob' || !Number.isFinite(length))
      throw new InputError('Git: unexpected object.');
    out.set(oid, data.subarray(newline + 1, newline + 1 + length).toString('utf8'));
    offset = newline + 1 + length + 1;
  }
  return out;
}

/** One tsconfig and the in-repo files it extends, outermost first, read as JSON data only. */
function configChain(tsconfig: Map<string, string>, start: string) {
  let path: string | undefined = start;
  const seen = new Set<string>();
  const chain: { dir: string; compilerOptions: Record<string, unknown> }[] = [];
  let references: string[] = [];
  while (path && tsconfig.has(path) && !seen.has(path) && seen.size < 5) {
    seen.add(path);
    const parsed = ts.parseConfigFileTextToJson(path, tsconfig.get(path) ?? '');
    const config = (parsed.config ?? {}) as {
      extends?: unknown;
      compilerOptions?: Record<string, unknown>;
      references?: unknown;
    };
    if (path === start && Array.isArray(config.references))
      references = config.references
        .map((r) => (r as { path?: unknown })?.path)
        .filter((r): r is string => typeof r === 'string')
        .map((r) => posix.normalize(posix.join(posix.dirname(start), r)))
        .map((r) => (r.endsWith('.json') ? r : `${r}/tsconfig.json`))
        .filter((r) => !r.startsWith('..'))
        .slice(0, 10);
    chain.unshift({ dir: posix.dirname(path), compilerOptions: config.compilerOptions ?? {} });
    path =
      typeof config.extends === 'string' && config.extends.startsWith('.')
        ? posix.normalize(
            posix.join(
              posix.dirname(path),
              config.extends.endsWith('.json') ? config.extends : `${config.extends}.json`,
            ),
          )
        : undefined;
    if (path?.startsWith('..')) path = undefined;
  }
  return { chain, references };
}

function compilerOptionsFrom(tsconfig: Map<string, string>) {
  // Data only: baseUrl, paths and allowJs. Plugins and anything executable are ignored.
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
  };
  // The root config plus the configs it references (Vite-style tsconfig.app.json, etc.).
  const root = configChain(tsconfig, 'tsconfig.json');
  const chain = [...root.chain, ...root.references.flatMap((r) => configChain(tsconfig, r).chain)];
  let baseUrl: string | undefined;
  const paths: Record<string, string[]> = {};
  for (const { dir, compilerOptions: c } of chain) {
    const base = typeof c.baseUrl === 'string' ? posix.normalize(posix.join(dir, c.baseUrl)) : dir;
    if (typeof c.baseUrl === 'string' && baseUrl === undefined) baseUrl = base;
    if (c.paths && typeof c.paths === 'object')
      for (const [k, v] of Object.entries(c.paths as Record<string, unknown>))
        if (Array.isArray(v))
          // Targets are stored relative to the repository root, then rebased below.
          paths[k] = v
            .filter((t): t is string => typeof t === 'string')
            .map((t) => posix.normalize(posix.join(base, t)));
    if (typeof c.allowJs === 'boolean') options.allowJs = c.allowJs;
  }
  if (baseUrl !== undefined)
    options.baseUrl = at(baseUrl === '.' ? '' : baseUrl).replace(/\/$/, '');
  if (Object.keys(paths).length) {
    const from = baseUrl ?? '.';
    options.paths = Object.fromEntries(
      Object.entries(paths).map(([k, v]) => [k, v.map((t) => `./${posix.relative(from, t)}`)]),
    );
    if (baseUrl === undefined) options.pathsBasePath = ROOT;
  }
  return options;
}

const isTest = (p: string) =>
  /(^|\/)(__tests__|tests?)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p);

function topLevelDeclarations(sf: SourceFile) {
  const names = new Set<string>();
  for (const s of sf.getStatements()) {
    if (Node.isVariableStatement(s)) s.getDeclarations().forEach((d) => names.add(d.getName()));
    else if (
      (Node.isFunctionDeclaration(s) ||
        Node.isClassDeclaration(s) ||
        Node.isInterfaceDeclaration(s) ||
        Node.isTypeAliasDeclaration(s) ||
        Node.isEnumDeclaration(s)) &&
      s.getName()
    )
      names.add(s.getName()!);
  }
  return [...names].sort(byString);
}
/** Owner name for code that runs at the top level of a file, outside any function. */
export const MODULE = '(module)';
const isTopFunction = (statement: Node) =>
  (Node.isFunctionDeclaration(statement) && !!statement.getName()) ||
  (Node.isVariableStatement(statement) &&
    statement.getDeclarations().some((d) => {
      const init = d.getInitializer();
      return !!init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init));
    }));
/** Data keys a piece of code touches: Prisma models through `prisma.<model>` and env vars. */
function dataKeys(node: Node) {
  const keys = new Set<string>();
  for (const access of node.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
    const target = access.getExpression();
    const name = access.getName();
    if (
      Node.isIdentifier(target) &&
      /^(prisma|db|client)$/i.test(target.getText()) &&
      !name.startsWith('$')
    )
      keys.add(`db:${name.toLowerCase()}`);
    if (target.getText() === 'process.env') keys.add(`env:${name}`);
  }
  for (const access of node.getDescendantsOfKind(SyntaxKind.ElementAccessExpression)) {
    const arg = access.getArgumentExpression();
    if (access.getExpression().getText() === 'process.env' && arg && Node.isStringLiteral(arg))
      keys.add(`env:${arg.getLiteralValue()}`);
  }
  return [...keys].sort(byString);
}
function functionData(sf: SourceFile) {
  const out: Record<string, string[]> = {};
  const add = (name: string, keys: string[]) => {
    if (keys.length) out[name] = [...new Set([...(out[name] ?? []), ...keys])].sort(byString);
  };
  for (const statement of sf.getStatements()) {
    if (Node.isFunctionDeclaration(statement) && statement.getName())
      add(statement.getName()!, dataKeys(statement));
    else if (isTopFunction(statement) && Node.isVariableStatement(statement))
      for (const d of statement.getDeclarations()) add(d.getName(), dataKeys(d));
    else add(MODULE, dataKeys(statement));
  }
  return out;
}
/** Each Prisma model's text, hashed, so a schema change counts as changing that model's data. */
function prismaModels(text: string) {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^\s*model\s+(\w+)\s*\{[\s\S]*?^\s*\}/gm))
    out[`db:${m[1].toLowerCase()}`] = createHash('sha256').update(m[0]).digest('hex').slice(0, 16);
  return out;
}
/** Which models each model points to through relation fields (`articles Article[]`). */
function prismaRelations(text: string) {
  const out: Record<string, string[]> = {};
  const models = [...text.matchAll(/^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm)];
  const names = new Set(models.map((m) => m[1]));
  for (const [, name, body] of models) {
    const targets = [...body.matchAll(/^\s*\w+\s+(\w+)/gm)]
      .map((f) => f[1])
      .filter((t) => names.has(t) && t !== name);
    if (targets.length)
      out[`db:${name.toLowerCase()}`] = [
        ...new Set(targets.map((t) => `db:${t.toLowerCase()}`)),
      ].sort(byString);
  }
  return out;
}

function functionHashes(sf: SourceFile) {
  const out: Record<string, string> = {};
  const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
  const moduleCode = sf
    .getStatements()
    .filter((st) => !isTopFunction(st) && !Node.isImportDeclaration(st))
    .map((st) => st.getText())
    .join('\n');
  if (moduleCode.trim()) out[MODULE] = hash(moduleCode);
  for (const statement of sf.getStatements()) {
    if (Node.isFunctionDeclaration(statement) && statement.getName())
      out[statement.getName()!] = hash(statement.getText());
    if (Node.isVariableStatement(statement))
      for (const d of statement.getDeclarations()) {
        const init = d.getInitializer();
        if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init)))
          out[d.getName()] = hash(d.getText());
      }
  }
  return Object.fromEntries(Object.entries(out).sort(([x], [y]) => byString(x, y)));
}
function topLevelFunctions(sf: SourceFile) {
  const names: string[] = [];
  for (const statement of sf.getStatements()) {
    if (Node.isFunctionDeclaration(statement) && statement.getName())
      names.push(statement.getName()!);
    if (Node.isVariableStatement(statement))
      for (const d of statement.getDeclarations()) {
        const init = d.getInitializer();
        if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init)))
          names.push(d.getName());
      }
  }
  return [...new Set(names)].sort(byString);
}
/** The top-level function a node belongs to, or undefined. Nested callbacks belong to their outer function. */
function ownerName(node: Node): string | undefined {
  let current: Node | undefined = node;
  let found: string | undefined;
  while (current && !Node.isSourceFile(current)) {
    const parent: Node | undefined = current.getParent();
    if (Node.isFunctionDeclaration(current) && parent && Node.isSourceFile(parent))
      found = current.getName();
    if (
      (Node.isArrowFunction(current) || Node.isFunctionExpression(current)) &&
      parent &&
      Node.isVariableDeclaration(parent) &&
      Node.isVariableStatement(parent.getParent()?.getParent() ?? parent) &&
      Node.isSourceFile(parent.getParent()?.getParent()?.getParent() ?? parent)
    )
      found = parent.getName();
    current = parent;
  }
  return found;
}
function declarationName(node: Node): string | undefined {
  if (Node.isFunctionDeclaration(node)) return node.getName();
  if (Node.isVariableDeclaration(node)) return node.getName();
  return undefined;
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head']);

/**
 * Express-style routes: `x.get('/path', ...handlers)` and mounts `x.use('/prefix', router)`.
 * A call only counts as a route when it also passes a function, so `map.get('key')` is ignored.
 */
/** Values that are routers or apps: `Router()`, `express()`, `express.Router()`, `fastify()`… */
const ROUTER_FACTORY = /(^|\.)(Router|express|fastify|Hono|Koa|createRouter|Elysia)$/;
/** Paths are printable ASCII without spaces, short, and free of secret-shaped text. */
const ROUTE_PATH = /^\/[\x21-\x7E]{0,199}$/;
const safePath = (path: string) => ROUTE_PATH.test(path) && !looksSecret(path);

function findRoutes(sources: Map<string, SourceFile>, known: Set<string>) {
  const functionsOf = new Map<string, string[]>();
  const fns = (path: string) => {
    if (!functionsOf.has(path)) functionsOf.set(path, topLevelFunctions(sources.get(path)!));
    return functionsOf.get(path)!;
  };
  const symbolOf = (expr: Node) => {
    const name = Node.isPropertyAccessExpression(expr) ? expr.getNameNode() : expr;
    let symbol = name.getSymbol();
    if (symbol?.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
    return symbol;
  };
  const functionAt = (expr: Node) => {
    const declaration = symbolOf(expr)
      ?.getDeclarations()
      .find((d) => declarationName(d));
    const path = declaration ? rel(declaration.getSourceFile().getFilePath()) : null;
    const name = declaration && declarationName(declaration);
    return path && name && known.has(path) && fns(path).includes(name) ? `${path}#${name}` : null;
  };
  /** `file#name` of the router or app a value is, or null if it isn't one we can see created. */
  const routerAt = (expr: Node) => {
    for (const d of symbolOf(expr)?.getDeclarations() ?? []) {
      if (!Node.isVariableDeclaration(d)) continue;
      let init = d.getInitializer();
      while (init && (Node.isAsExpression(init) || Node.isParenthesizedExpression(init)))
        init = init.getExpression();
      if (
        init &&
        (Node.isCallExpression(init) || Node.isNewExpression(init)) &&
        ROUTER_FACTORY.test(init.getExpression().getText())
      ) {
        const path = rel(d.getSourceFile().getFilePath());
        if (path && known.has(path)) return `${path}#${d.getName()}`;
      }
    }
    return null;
  };
  const routes: Route[] = [];
  const mounts: Mount[] = [];
  for (const [file, sf] of sources) {
    if (isTest(file)) continue;
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || !Node.isIdentifier(callee.getExpression()))
        continue;
      const method = callee.getName();
      if (method !== 'use' && !HTTP_METHODS.has(method)) continue;
      const [first, ...rest] = call.getArguments();
      if (
        !first ||
        !(Node.isStringLiteral(first) || Node.isNoSubstitutionTemplateLiteral(first)) ||
        !rest.length
      )
        continue;
      const path = first.getLiteralValue();
      if (!safePath(path)) continue;
      const router = routerAt(callee.getExpression());
      if (!router) continue;
      if (method === 'use') {
        for (const arg of rest) {
          const target = routerAt(arg);
          if (target && target !== router) mounts.push({ file, prefix: path, router, target });
        }
        continue;
      }
      const isInline = (a: Node) => Node.isArrowFunction(a) || Node.isFunctionExpression(a);
      if (!rest.some((a) => isInline(a) || functionAt(a))) continue;
      // An inline handler runs the functions its body uses, not the rest of the file.
      const handlers = rest.flatMap((a) =>
        isInline(a)
          ? a
              .getDescendantsOfKind(SyntaxKind.Identifier)
              .map(functionAt)
              .filter((h): h is string => !!h)
          : [functionAt(a)].filter((h): h is string => !!h),
      );
      routes.push({
        method: method.toUpperCase(),
        path,
        file,
        line: call.getStartLineNumber(),
        router,
        handlers: [...new Set(handlers)],
        ...(rest.some(isInline) ? { inline: true as const } : {}),
        hash: createHash('sha256').update(call.getText()).digest('hex').slice(0, 16),
      });
    }
  }
  const order = (x: { file: string }, y: { file: string }) => byString(x.file, y.file);
  return {
    routes: routes.sort((x, y) => order(x, y) || x.line - y.line),
    mounts: mounts.sort((x, y) => order(x, y) || byString(x.prefix, y.prefix)),
  };
}

export interface Endpoint {
  /** `GET /api/tags/:tag`: method and the full path including mount prefixes. */
  name: string;
  method: string;
  path: string;
  file: string;
  line: number;
  handlers: string[];
  inline?: true;
  hash: string;
}
const joinPath = (prefix: string, path: string) =>
  `/${[prefix, path].join('/').split('/').filter(Boolean).join('/')}`;
/** At most this many endpoints are read from one revision, and prefixes per router. */
export const ENDPOINT_LIMIT = 2000;
const PREFIX_LIMIT = 20;
/** Routes with their full paths, following mounts through each router, cycle-safe and bounded. */
export function endpoints(map: RepoMap): Endpoint[] {
  const mountsInto = new Map<string, Mount[]>();
  for (const m of map.mounts ?? [])
    mountsInto.set(m.target, [...(mountsInto.get(m.target) ?? []), m]);
  const memo = new Map<string, string[]>();
  const prefixes = (router: string, visiting: Set<string>): string[] => {
    if (memo.has(router)) return memo.get(router)!;
    const into = (mountsInto.get(router) ?? []).filter((m) => !visiting.has(m.router));
    if (!into.length) return [''];
    visiting.add(router);
    const found = new Set<string>();
    for (const m of into)
      for (const p of prefixes(m.router, visiting)) {
        if (found.size >= PREFIX_LIMIT) break;
        found.add(joinPath(p, m.prefix));
      }
    visiting.delete(router);
    const list = [...found].sort(byString);
    memo.set(router, list);
    return list;
  };
  const out = new Map<string, Endpoint>();
  for (const r of map.routes ?? []) {
    for (const prefix of prefixes(r.router ?? r.file, new Set())) {
      if (out.size >= ENDPOINT_LIMIT) break;
      const path = joinPath(prefix, r.path);
      const name = `${r.method} ${path}`;
      const seen = out.get(name);
      // The same method and path registered twice: the request can reach either, so keep both.
      if (seen) seen.handlers = [...new Set([...seen.handlers, ...r.handlers])];
      else out.set(name, { ...r, name, path, handlers: [...r.handlers] });
    }
  }
  return [...out.values()].sort((x, y) => byString(x.path, y.path) || byString(x.method, y.method));
}

export function buildMap(repo: string, ref = 'HEAD'): RepoMap {
  const started = Date.now();
  const top = root(repo);
  const sha = commit(top, ref);
  const entries = listTree(top, sha);
  const skipped: RepoMap['skipped'] = [];
  const warnings: string[] = [
    'Edges are static imports and statically resolvable calls at one commit. Callbacks, dynamic dispatch, conditions and runtime configuration are not modeled.',
  ];

  const schemas = entries.filter(
    (e) => e.path.endsWith('.prisma') && e.mode.startsWith('100') && e.size <= mapLimits.fileBytes,
  );
  const schemaText = readBlobs(
    top,
    schemas.slice(0, 20).map((e) => e.oid),
  );
  const dataModels: Record<string, string> = {};
  const dataRelations: Record<string, string[]> = {};
  for (const e of schemas.slice(0, 20)) {
    Object.assign(dataModels, prismaModels(schemaText.get(e.oid) ?? ''));
    Object.assign(dataRelations, prismaRelations(schemaText.get(e.oid) ?? ''));
  }
  const tsconfigs = entries.filter(
    (e) => /(^|\/)tsconfig[^/]*\.json$/.test(e.path) && e.mode.startsWith('100'),
  );
  const packageJsons = entries.filter(
    (e) => /(^|\/)package\.json$/.test(e.path) && e.mode.startsWith('100'),
  );
  // Config files are data, read with their own bounds: shallowest first, at most 250 files and 4 MB.
  const depth = (p: string) => p.split('/').length;
  let configBytes = 0;
  const configs = [...tsconfigs.slice(0, 50), ...packageJsons]
    .filter(
      (e) => e.size <= mapLimits.fileBytes && !e.path.split('/').some((s) => SKIP_DIR.test(s)),
    )
    .sort((x, y) => depth(x.path) - depth(y.path) || byString(x.path, y.path))
    .slice(0, 250)
    .filter((e) => (configBytes += e.size) <= 4_000_000);
  const configText = readBlobs(
    top,
    configs.map((e) => e.oid),
  );
  const configByPath = new Map(configs.map((e) => [e.path, configText.get(e.oid) ?? '']));
  const options = compilerOptionsFrom(configByPath);

  const candidates: Entry[] = [];
  let total = 0;
  for (const e of entries.sort((a, b) => byString(a.path, b.path))) {
    const code = SOURCE.test(e.path) || (options.allowJs && SCRIPT.test(e.path));
    if (!code) continue;
    const reason = e.path.split('/').some((s) => SKIP_DIR.test(s))
      ? null // generated or vendored: ignored without noise
      : CONTROL.test(e.path)
        ? 'File name contains control characters.'
        : !['100644', '100755'].includes(e.mode)
          ? 'Symlinks and submodules are not analyzed.'
          : /\.d\.[cm]?ts$/.test(e.path)
            ? null
            : /\.min\.[cm]?js$/.test(e.path)
              ? null
              : e.size > mapLimits.fileBytes
                ? 'File exceeds the 100 KB analysis limit.'
                : candidates.length >= mapLimits.files
                  ? `Repository exceeds the ${mapLimits.files}-file map limit.`
                  : total + e.size > mapLimits.totalBytes
                    ? 'Repository exceeds the 20 MB map limit.'
                    : '';
    if (reason === null) continue;
    if (reason) {
      skipped.push({ path: e.path, reason });
      continue;
    }
    total += e.size;
    candidates.push(e);
  }
  const text = readBlobs(
    top,
    candidates.map((e) => e.oid),
  );

  const project = new Project({
    useInMemoryFileSystem: true,
    skipLoadingLibFiles: true,
    compilerOptions: options,
  });
  const fs = project.getFileSystem();
  for (const [path, body] of configByPath)
    if (path.endsWith('package.json')) fs.writeFileSync(at(path), body);
  const sources = new Map<string, SourceFile>();
  for (const e of candidates)
    sources.set(
      e.path,
      project.createSourceFile(at(e.path), text.get(e.oid) ?? '', { overwrite: true }),
    );
  const known = new Set(sources.keys());

  const host: ts.ModuleResolutionHost = {
    fileExists: (p) => known.has(rel(p) ?? '') || configByPath.has(rel(p) ?? ''),
    readFile: (p) => {
      const r = rel(p);
      return r ? (configByPath.get(r) ?? (sources.get(r)?.getFullText() || undefined)) : undefined;
    },
    directoryExists: (d) => {
      const r = rel(d) ?? (d === ROOT ? '' : null);
      if (r === null) return false;
      return r === '' || [...known, ...configByPath.keys()].some((p) => p.startsWith(`${r}/`));
    },
    realpath: (p) => p,
    getCurrentDirectory: () => ROOT,
  };
  const cache = ts.createModuleResolutionCache(ROOT, (s) => s, options);
  const resolveSpecifier = (specifier: string, from: string) => {
    const result = ts.resolveModuleName(specifier, at(from), options, host, cache).resolvedModule;
    const target = result ? rel(result.resolvedFileName) : null;
    return target && known.has(target) ? target : null;
  };
  const packageName = (s: string) =>
    s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0];
  // Packages that live in this repository (workspaces) resolve to their source, not to npm.
  const workspaces = new Map<string, { dir: string; entries: string[] }>();
  for (const [path, body] of configByPath) {
    if (!path.endsWith('package.json') || path === 'package.json') continue;
    try {
      const pkg = JSON.parse(body) as Record<string, unknown>;
      if (typeof pkg.name !== 'string') continue;
      const dir = posix.dirname(path);
      const fields = [pkg.source, pkg.types, pkg.module, pkg.main].filter(
        (v): v is string => typeof v === 'string',
      );
      workspaces.set(pkg.name, {
        dir,
        entries: [
          ...fields.flatMap((f) => {
            const p = posix.normalize(posix.join(dir, f));
            return [
              p,
              p.replace(/\.[cm]?js$/, '.ts'),
              p.replace(/\.[cm]?js$/, '.tsx'),
              p.replace(/\.d\.ts$/, '.ts'),
            ];
          }),
          `${dir}/src/index.ts`,
          `${dir}/src/index.tsx`,
          `${dir}/index.ts`,
        ],
      });
    } catch {
      // Unparseable package.json files are reported below.
    }
  }
  const workspaceTarget = (specifier: string) => {
    const pkg = workspaces.get(packageName(specifier));
    if (!pkg) return null;
    const sub = specifier.slice(packageName(specifier).length + 1);
    const tries = sub
      ? [`${pkg.dir}/${sub}`, `${pkg.dir}/src/${sub}`].flatMap((b) => [
          `${b}.ts`,
          `${b}.tsx`,
          `${b}/index.ts`,
          b,
        ])
      : pkg.entries;
    return tries.find((t) => known.has(t)) ?? null;
  };
  const aliasPatterns = Object.keys(options.paths ?? {}).map(
    (k) => new RegExp(`^${k.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace('*', '.*')}$`),
  );

  const edges = new Map<string, Set<EdgeKind>>();
  const externals = new Map<string, Set<string>>();
  const unresolved = new Map<string, RepoMap['unresolved'][number]>();
  const notAnalyzed = new Map<string, RepoMap['notAnalyzed'][number]>();
  const tracked = new Set(entries.map((e) => e.path));
  const add = (from: string, specifier: string, kind: EdgeKind) => {
    const target = resolveSpecifier(specifier, from) ?? workspaceTarget(specifier);
    if (target) {
      if (target === from) return;
      const key = `${from}\0${target}`;
      edges.set(key, (edges.get(key) ?? new Set()).add(kind));
    } else if (
      !specifier.startsWith('.') &&
      !specifier.startsWith('/') &&
      !aliasPatterns.some((r) => r.test(specifier))
    ) {
      const name = specifier.startsWith('node:') ? specifier : packageName(specifier);
      externals.set(name, (externals.get(name) ?? new Set()).add(from));
    } else {
      const target = posix.normalize(posix.join(posix.dirname(from), specifier.replace(/^\//, '')));
      if (tracked.has(target))
        notAnalyzed.set(`${from}\0${specifier}`, { from, specifier, target });
      else unresolved.set(`${from}\0${specifier}`, { from, specifier });
    }
  };

  const files: MapFile[] = [];
  for (const [path, sf] of sources) {
    for (const d of sf.getImportDeclarations())
      add(path, d.getModuleSpecifierValue(), d.isTypeOnly() ? 'type' : 'value');
    for (const d of sf.getExportDeclarations()) {
      const s = d.getModuleSpecifierValue();
      if (s) add(path, s, d.isTypeOnly() ? 'type' : 'reexport');
    }
    for (const d of sf.getDescendantsOfKind(SyntaxKind.ImportEqualsDeclaration)) {
      const ref = d.getModuleReference();
      if (Node.isExternalModuleReference(ref)) {
        const e = ref.getExpression();
        if (e && Node.isStringLiteral(e))
          add(path, e.getLiteralValue(), d.isTypeOnly() ? 'type' : 'require');
      }
    }
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const [arg] = call.getArguments();
      if (!arg || !(Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg)))
        continue;
      const callee = call.getExpression();
      if (callee.getKind() === SyntaxKind.ImportKeyword)
        add(path, arg.getLiteralValue(), 'dynamic');
      else if (Node.isIdentifier(callee) && callee.getText() === 'require')
        add(path, arg.getLiteralValue(), 'require');
    }
    const body = sf.getFullText();
    files.push({
      path,
      oid: candidates.find((e) => e.path === path)!.oid,
      bytes: candidates.find((e) => e.path === path)!.size,
      test: isTest(path),
      exports: [...sf.getExportedDeclarations().keys()].sort(byString),
      functions: topLevelFunctions(sf),
      functionHashes: functionHashes(sf),
      functionData: functionData(sf),
      declarations: topLevelDeclarations(sf),
      hiddenUnicode: HIDDEN.test(body.replace(/^\uFEFF/, '')),
      ...(SECRET_PATH.test(path)
        ? { aiExcluded: 'Path looks like a secret or credential file.' }
        : looksSecret(body)
          ? { aiExcluded: 'Content matches a known secret or token pattern.' }
          : {}),
    });
  }
  if (files.some((f) => f.hiddenUnicode))
    warnings.push(
      'Some files contain invisible or bidirectional Unicode characters. Review them before trusting what they appear to say.',
    );

  const calls = new Map<string, CallEdge>();
  if (Date.now() - started > mapLimits.ms)
    warnings.push('Time budget reached before call analysis; calls are omitted.');
  else
    for (const [path, sf] of sources) {
      // Uses, not just calls: f(), ns.f() and references such as router.get('/', handler),
      // which is how frameworks wire code together. Code outside functions is owned by MODULE.
      for (const name of sf.getDescendantsOfKind(SyntaxKind.Identifier)) {
        const parent = name.getParent();
        if (
          !parent ||
          (declarationName(parent) === name.getText() &&
            (parent as { getNameNode?: () => Node }).getNameNode?.() === name)
        )
          continue;
        if (
          Node.isPropertyAccessExpression(parent) &&
          parent.getExpression() === name &&
          !Node.isCallExpression(parent.getParent())
        )
          continue;
        if (
          Node.isImportSpecifier(parent) ||
          Node.isExportSpecifier(parent) ||
          Node.isImportClause(parent)
        )
          continue;
        let symbol = name.getSymbol();
        if (!symbol) continue;
        if (symbol.isAlias()) symbol = symbol.getAliasedSymbol() ?? symbol;
        const declaration = symbol.getDeclarations().find((d) => declarationName(d));
        if (!declaration) continue;
        const targetPath = rel(declaration.getSourceFile().getFilePath());
        const targetName = declarationName(declaration);
        if (!targetPath || !known.has(targetPath) || !targetName) continue;
        const topLevel = Node.isFunctionDeclaration(declaration)
          ? Node.isSourceFile(declaration.getParent())
          : Node.isSourceFile(declaration.getParent()?.getParent()?.getParent());
        if (!topLevel || !topLevelFunctions(sources.get(targetPath)!).includes(targetName))
          continue;
        const owner = ownerName(name) ?? MODULE;
        const from = `${path}#${owner}`,
          to = `${targetPath}#${targetName}`;
        if (from !== to) calls.set(`${from}\0${to}`, { from, to, crossFile: path !== targetPath });
      }
      if (Date.now() - started > mapLimits.ms) {
        warnings.push('Time budget reached during call analysis; calls are partial.');
        break;
      }
    }

  const { routes, mounts } = findRoutes(sources, known);

  const edgeList: MapEdge[] = [...edges]
    .map(([key, kinds]) => {
      const [from, to] = key.split('\0');
      return { from, to, kinds: [...kinds].sort(byString) };
    })
    .sort((a, b) => byString(a.from, b.from) || byString(a.to, b.to));
  const paths = files.map((f) => f.path).sort(byString);
  const metrics = computeMetrics(paths, edgeList);
  const tests = new Set(files.filter((f) => f.test).map((f) => f.path));
  const declared = new Set<string>();
  for (const [path, body] of configByPath) {
    if (!path.endsWith('package.json')) continue;
    try {
      const pkg = JSON.parse(body) as { main?: unknown; bin?: unknown };
      const targets = [
        pkg.main,
        ...(typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {})),
      ];
      for (const t of targets)
        if (typeof t === 'string') {
          const p = posix.normalize(posix.join(posix.dirname(path), t));
          for (const c of [p, p.replace(/\.[cm]?js$/, '.ts'), p.replace(/\.[cm]?js$/, '.tsx')])
            if (known.has(c)) declared.add(c);
        }
    } catch {
      warnings.push(`Could not parse ${path}.`);
    }
  }
  const entryPoints = paths.filter(
    (p) => declared.has(p) || (metrics[p].fanIn === 0 && !tests.has(p)),
  );
  const folders = new Map<string, string[]>();
  for (const p of paths) {
    const d = dirname(p) === '.' ? '' : dirname(p);
    folders.set(d, [...(folders.get(d) ?? []), p]);
  }

  return {
    version: MAP_VERSION,
    commit: sha,
    files: files.sort((a, b) => byString(a.path, b.path)),
    edges: edgeList,
    externals: [...externals]
      .map(([name, importers]) => ({ name, importers: [...importers].sort(byString) }))
      .sort((a, b) => byString(a.name, b.name)),
    unresolved: [...unresolved.values()].sort(
      (a, b) => byString(a.from, b.from) || byString(a.specifier, b.specifier),
    ),
    notAnalyzed: [...notAnalyzed.values()].sort(
      (a, b) => byString(a.from, b.from) || byString(a.specifier, b.specifier),
    ),
    dataModels,
    dataRelations,
    calls: [...calls.values()].sort((a, b) => byString(a.from, b.from) || byString(a.to, b.to)),
    routes,
    mounts,
    folders: [...folders]
      .map(([path, fs]) => ({ path, files: fs }))
      .sort((a, b) => byString(a.path, b.path)),
    metrics,
    cycles: stronglyConnected(paths, edgeList),
    entryPoints,
    skipped,
    warnings,
  };
}

function computeMetrics(paths: string[], edges: MapEdge[]) {
  const out = new Map<string, string[]>(paths.map((p) => [p, []]));
  const fanIn = new Map<string, number>(paths.map((p) => [p, 0]));
  for (const e of edges) {
    out.get(e.from)!.push(e.to);
    fanIn.set(e.to, fanIn.get(e.to)! + 1);
  }
  // PageRank with importance flowing from importer to imported file.
  const n = paths.length || 1,
    d = 0.85;
  let rank = new Map(paths.map((p) => [p, 1 / n]));
  for (let i = 0; i < 40; i++) {
    const dangling = paths.filter((p) => !out.get(p)!.length).reduce((s, p) => s + rank.get(p)!, 0);
    const next = new Map(paths.map((p) => [p, (1 - d) / n + (d * dangling) / n]));
    for (const p of paths)
      for (const t of out.get(p)!)
        next.set(t, next.get(t)! + (d * rank.get(p)!) / out.get(p)!.length);
    rank = next;
  }
  return Object.fromEntries(
    paths.map((p) => [
      p,
      {
        fanIn: fanIn.get(p)!,
        fanOut: out.get(p)!.length,
        rank: Math.round(rank.get(p)! * 1e6) / 1e6,
      },
    ]),
  ) as Record<string, FileMetrics>;
}

function stronglyConnected(paths: string[], edges: MapEdge[]) {
  const next = new Map<string, string[]>(paths.map((p) => [p, []]));
  for (const e of edges) next.get(e.from)!.push(e.to);
  let index = 0;
  const idx = new Map<string, number>(),
    low = new Map<string, number>(),
    stack: string[] = [],
    on = new Set<string>(),
    out: string[][] = [];
  const visit = (v: string) => {
    // Iterative Tarjan to stay safe on deep import chains.
    const work: [string, number][] = [[v, 0]];
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    on.add(v);
    while (work.length) {
      const frame = work[work.length - 1];
      const [node, i] = frame;
      const targets = next.get(node)!;
      if (i < targets.length) {
        frame[1]++;
        const w = targets[i];
        if (!idx.has(w)) {
          idx.set(w, index);
          low.set(w, index++);
          stack.push(w);
          on.add(w);
          work.push([w, 0]);
        } else if (on.has(w)) low.set(node, Math.min(low.get(node)!, idx.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent)!, low.get(node)!));
      }
      if (low.get(node) === idx.get(node)) {
        const component: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          on.delete(w);
          component.push(w);
        } while (w !== node);
        if (component.length > 1) out.push(component.sort(byString));
      }
    }
  };
  for (const p of paths) if (!idx.has(p)) visit(p);
  return out.sort((a, b) => byString(a[0], b[0]));
}

/** Files that changed between two maps, by blob identity. */
export function changedFiles(base: RepoMap, head: RepoMap) {
  const before = new Map(base.files.map((f) => [f.path, f.oid]));
  const after = new Map(head.files.map((f) => [f.path, f.oid]));
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((p) => before.get(p) !== after.get(p))
    .sort(byString);
}

export function diffMaps(base: RepoMap, head: RepoMap) {
  const key = (e: MapEdge) => `${e.from}\n${e.to}`;
  const b = new Set(base.edges.map(key)),
    h = new Set(head.edges.map(key));
  const top = (p: string) => p.split('/')[0];
  const addedEdges = head.edges.filter((e) => !b.has(key(e)));
  return {
    changed: changedFiles(base, head),
    addedFiles: head.files
      .filter((f) => !base.files.some((g) => g.path === f.path))
      .map((f) => f.path),
    removedFiles: base.files
      .filter((f) => !head.files.some((g) => g.path === f.path))
      .map((f) => f.path),
    addedEdges,
    removedEdges: base.edges.filter((e) => !h.has(key(e))),
    /** New dependencies between different top-level folders, e.g. UI code starting to import server code. */
    crossFolderAdded: addedEdges.filter(
      (e) => e.from.includes('/') && e.to.includes('/') && top(e.from) !== top(e.to),
    ),
  };
}

/**
 * Everything that transitively depends on the given files, with one shortest import path back
 * to a changed file as evidence for each.
 */
/** Breadth-first over importers: every file that transitively imports a seed, with one shortest path. */
function coneOver(edges: { from: string; to: string }[], seeds: string[]) {
  const importers = new Map<string, string[]>();
  for (const e of edges) importers.set(e.to, [...(importers.get(e.to) ?? []), e.from]);
  const path = new Map<string, string[]>();
  const queue = [...new Set(seeds)].sort(byString);
  for (const c of queue) path.set(c, [c]);
  for (let i = 0; i < queue.length; i++)
    for (const parent of [...new Set(importers.get(queue[i]) ?? [])].sort(byString))
      if (!path.has(parent)) {
        path.set(parent, [parent, ...path.get(queue[i])!]);
        queue.push(parent);
      }
  return path;
}

/**
 * Everything that transitively depends on the given files, with one shortest import path back
 * to a changed file as evidence for each.
 */
export function impactCone(map: RepoMap, changed: string[]) {
  return coneOver(
    map.edges,
    changed.filter((c) => map.files.some((f) => f.path === c)),
  );
}

/**
 * Where two branches' changes could meet: files that depend on something each side changed.
 * Cones are walked over the union of base, A and B imports, so a side that newly imports the
 * other side's change, or imports a file the other side deleted, is caught. Each result is a
 * review candidate with its import paths as evidence, not proof of a behavioral conflict.
 */
/**
 * Top-level functions a side added, removed or edited, as `path#name`. Uses per-function source
 * hashes, so a change elsewhere in the same file doesn't count against an untouched function.
 */
export function changedFunctions(base: RepoMap, head: RepoMap) {
  const before = new Map(base.files.map((f) => [f.path, f.functionHashes ?? {}]));
  const after = new Map(head.files.map((f) => [f.path, f.functionHashes ?? {}]));
  const out: string[] = [];
  for (const path of changedFiles(base, head)) {
    const x = before.get(path) ?? {},
      y = after.get(path) ?? {};
    for (const name of new Set([...Object.keys(x), ...Object.keys(y)]))
      if (x[name] !== y[name]) out.push(`${path}#${name}`);
  }
  return out.sort(byString);
}

/** Data models whose schema a side changed, as `db:<model>`. */
export function changedData(base: RepoMap, head: RepoMap) {
  const x = base.dataModels ?? {},
    y = head.dataModels ?? {};
  return [...new Set([...Object.keys(x), ...Object.keys(y)])]
    .filter((k) => x[k] !== y[k])
    .sort(byString);
}

/** Helpers used by more functions than this are too common to count as a meaningful link. */
export const HUB_LIMIT = 10;

export interface SharedLink {
  kind: 'helper' | 'data';
  /** The shared helper (`path#name`) or data key (`db:article`, `env:JWT_SECRET`). */
  via: string;
  /** The changed function (or `db:` model for a schema change) on each side that uses it. */
  a: string;
  b: string;
}

/**
 * Changes that never call each other but meet through something both use: the same helper
 * function, the same database model, or the same environment variable. These are how most
 * Git-clean conflicts in application code connect.
 */
function sharedLinks(
  base: RepoMap,
  a: RepoMap,
  b: RepoMap,
  fnA: string[],
  fnB: string[],
  calls: CallEdge[],
) {
  const usedBy = new Map<string, Set<string>>();
  for (const c of calls) usedBy.set(c.to, (usedBy.get(c.to) ?? new Set()).add(c.from));
  const uses = (fn: string) => new Set(calls.filter((c) => c.from === fn).map((c) => c.to));
  const dataOf = (map: RepoMap, fn: string) => {
    const at = fn.lastIndexOf('#');
    return (
      map.files.find((f) => f.path === fn.slice(0, at))?.functionData?.[fn.slice(at + 1)] ?? []
    );
  };
  // Each side's touch points: helpers its changed functions use, and data they or it change.
  const side = (map: RepoMap, fns: string[], schema: string[]) => {
    const helpers = new Map<string, string>();
    const data = new Map<string, string>();
    for (const fn of fns) {
      for (const h of uses(fn))
        if ((usedBy.get(h)?.size ?? 0) <= HUB_LIMIT && !helpers.has(h)) helpers.set(h, fn);
      for (const d of [...dataOf(map, fn), ...dataOf(base, fn)]) if (!data.has(d)) data.set(d, fn);
    }
    for (const d of schema) {
      data.set(d, d);
      // A schema change also reaches models related to it, in either direction.
      const rel = { ...base.dataRelations, ...map.dataRelations };
      for (const r of rel[d] ?? []) if (!data.has(r)) data.set(r, d);
      for (const [m, targets] of Object.entries(rel))
        if (targets.includes(d) && !data.has(m)) data.set(m, d);
    }
    return { helpers, data };
  };
  const sa = side(a, fnA, changedData(base, a)),
    sb = side(b, fnB, changedData(base, b));
  const links: SharedLink[] = [];
  for (const [h, fa] of sa.helpers)
    if (sb.helpers.has(h)) links.push({ kind: 'helper', via: h, a: fa, b: sb.helpers.get(h)! });
  for (const [d, fa] of sa.data)
    if (sb.data.has(d)) links.push({ kind: 'data', via: d, a: fa, b: sb.data.get(d)! });
  return links.sort((x, y) => byString(x.kind + x.via, y.kind + y.via));
}

export interface EndpointChange {
  /** `GET /api/tags/:tag` */
  endpoint: string;
  /** added or removed by this side, its registration edited, or behavior it runs changed. */
  status: 'added' | 'removed' | 'edited' | 'affected';
  file: string;
  line: number;
  /** For affected endpoints: the call path from its handler to the changed function. */
  via?: string[];
  /** Every function this side changed that the endpoint runs. */
  runs?: string[];
}
/**
 * The endpoints a side adds, removes or edits, and the existing ones whose handlers reach code
 * it changed. This is how a change shows up to someone using the app.
 */
export function endpointChanges(
  base: RepoMap,
  head: RepoMap,
  cone: Map<string, string[]>,
): EndpointChange[] {
  // Changed functions an endpoint runs: forward over calls from its handlers.
  const changed = new Set(
    [...cone]
      .filter(([id, path]) => path.length === 1 && !id.endsWith(`#${MODULE}`))
      .map(([id]) => id),
  );
  const calls = new Map<string, string[]>();
  for (const c of [...base.calls, ...head.calls])
    calls.set(c.from, [...(calls.get(c.from) ?? []), c.to]);
  const reaching = (start: string[]) => {
    const seen = new Set(start);
    const queue = [...start];
    for (let i = 0; i < queue.length && seen.size < 5000; i++)
      for (const next of calls.get(queue[i]) ?? [])
        if (!seen.has(next)) (seen.add(next), queue.push(next));
    return [...seen]
      .filter((id) => changed.has(id))
      .sort(byString)
      .slice(0, 20);
  };
  const before = new Map(endpoints(base).map((e) => [e.name, e]));
  const after = new Map(endpoints(head).map((e) => [e.name, e]));
  const out: EndpointChange[] = [];
  for (const [name, e] of after) {
    const old = before.get(name);
    // An inline handler is owned by its file's top-level code; editing other top-level code
    // there is not a change to what this endpoint does, unless that code calls changed code.
    const reach = e.handlers
      .map((h) => cone.get(h))
      .find((path) => path && !(path.length === 1 && path[0].endsWith(`#${MODULE}`)));
    const runs = reaching(e.handlers);
    const status = !old ? 'added' : old.hash !== e.hash ? 'edited' : reach ? 'affected' : null;
    if (status)
      out.push({
        endpoint: name,
        status,
        file: e.file,
        line: e.line,
        ...(reach ? { via: reach } : {}),
        ...(runs.length ? { runs } : {}),
      });
  }
  for (const [name, e] of before)
    if (!after.has(name))
      out.push({ endpoint: name, status: 'removed', file: e.file, line: e.line });
  const rank = { added: 0, removed: 1, edited: 2, affected: 3 };
  return out.sort(
    (x, y) =>
      rank[x.status] - rank[y.status] ||
      (x.via?.length ?? 0) - (y.via?.length ?? 0) ||
      byString(x.endpoint, y.endpoint),
  );
}

/** Call paths from an endpoint's handlers to everything it runs, nearest first. */
function runPaths(handlers: string[], next: Map<string, string[]>) {
  const path = new Map<string, string[]>();
  const queue = [...handlers];
  for (const h of handlers) path.set(h, [h]);
  for (let i = 0; i < queue.length && path.size < 5000; i++)
    for (const n of [...(next.get(queue[i]) ?? [])].sort(byString))
      if (!path.has(n)) (path.set(n, [...path.get(queue[i])!, n]), queue.push(n));
  return path;
}
export interface SharedEndpoint {
  endpoint: string;
  /** The nearest changed function on each side that a request to it runs, with the call path. */
  viaA: string[];
  viaB: string[];
}
/**
 * Endpoints whose requests would run code changed on both sides once merged, including an
 * endpoint one side adds that runs code the other side changed.
 */
function sharedEndpoints(
  a: RepoMap,
  b: RepoMap,
  calls: CallEdge[],
  fnA: string[],
  fnB: string[],
  routesA: EndpointChange[],
  routesB: EndpointChange[],
): SharedEndpoint[] {
  const next = new Map<string, string[]>();
  for (const c of calls) next.set(c.from, [...(next.get(c.from) ?? []), c.to]);
  const all = new Map<string, Endpoint>();
  for (const e of [...endpoints(a), ...endpoints(b)]) {
    const seen = all.get(e.name);
    all.set(
      e.name,
      seen ? { ...seen, handlers: [...new Set([...seen.handlers, ...e.handlers])] } : e,
    );
  }
  const out: SharedEndpoint[] = [];
  const real = (fns: string[]) => new Set(fns.filter((f) => !f.endsWith(`#${MODULE}`)));
  const setA = real(fnA),
    setB = real(fnB);
  for (const e of all.values()) {
    const paths = runPaths(e.handlers, next);
    const first = (set: Set<string>) =>
      [...paths].filter(([id]) => set.has(id)).sort(([, x], [, y]) => x.length - y.length)[0]?.[1];
    // A side that adds or edits the route itself changed what this endpoint runs.
    const route = (changes: EndpointChange[]) => {
      const c = changes.find(
        (x) => x.endpoint === e.name && (x.status === 'added' || x.status === 'edited'),
      );
      return c ? [`${c.file}#${MODULE}`] : undefined;
    };
    const viaA = first(setA) ?? route(routesA),
      viaB = first(setB) ?? route(routesB);
    if (viaA && viaB) out.push({ endpoint: e.name, viaA, viaB });
  }
  return out.sort(
    (x, y) =>
      x.viaA.length + x.viaB.length - (y.viaA.length + y.viaB.length) ||
      byString(x.endpoint, y.endpoint),
  );
}

function registries(maps: RepoMap[]) {
  const out = new Set<string>();
  for (const m of maps) {
    for (const r of m.routes ?? []) out.add(r.file);
    for (const x of m.mounts ?? []) out.add(x.file);
    for (const e of m.edges) if (e.kinds.includes('reexport')) out.add(e.from);
    for (const f of m.files)
      if (/(^|\/)(index\.[cm]?[jt]sx?$|routes?([./]|$)|routers?([./]|$))/i.test(f.path))
        out.add(f.path);
  }
  return [...out].sort(byString);
}

export function possibleInteractions(base: RepoMap, a: RepoMap, b: RepoMap) {
  const changedA = changedFiles(base, a),
    changedB = changedFiles(base, b);
  // Tests are evidence, not behavior: two sides adding tests that share a helper is not a link.
  const tests = new Set(
    [...base.files, ...a.files, ...b.files].filter((f) => f.test).map((f) => f.path),
  );
  const inTest = (id: string) => tests.has(id.slice(0, id.lastIndexOf('#')));
  // Function level first: callers that reach a function each side changed. Sharper than files,
  // and the union of all three call graphs catches a side that starts calling the other's change.
  const fnA = changedFunctions(base, a).filter((f) => !inTest(f)),
    fnB = changedFunctions(base, b).filter((f) => !inTest(f));
  const calls = [...base.calls, ...a.calls, ...b.calls].filter((c) => !inTest(c.from));
  const callConeA = coneOver(calls, fnA),
    callConeB = coneOver(calls, fnB);
  const live = new Set(
    [...a.files, ...b.files].flatMap((f) =>
      Object.keys(f.functionHashes ?? {}).map((n) => `${f.path}#${n}`),
    ),
  );
  const functionInteractions = [...callConeA.keys()]
    .filter((fn) => callConeB.has(fn) && live.has(fn))
    .map((fn) => ({ function: fn, viaA: callConeA.get(fn)!, viaB: callConeB.get(fn)! }))
    .sort(
      (x, y) =>
        x.viaA.length + x.viaB.length - (y.viaA.length + y.viaB.length) ||
        byString(x.function, y.function),
    );
  const endpointsA = endpointChanges(base, a, callConeA),
    endpointsB = endpointChanges(base, b, callConeB);
  const union = [...base.edges, ...a.edges, ...b.edges];
  const coneA = coneOver(union, changedA),
    coneB = coneOver(union, changedB);
  const exists = new Set([...a.files, ...b.files].map((f) => f.path));
  return {
    changedA,
    changedB,
    changedFunctionsA: fnA,
    changedFunctionsB: fnB,
    functionInteractions,
    sharedLinks: sharedLinks(base, a, b, fnA, fnB, calls),
    endpointsA,
    endpointsB,
    sharedEndpoints: sharedEndpoints(a, b, calls, fnA, fnB, endpointsA, endpointsB),
    /** Files that mostly register or re-export other code: routers, apps and index files. */
    registries: registries([base, a, b]),
    interactions: [...coneA.keys()]
      .filter((p) => coneB.has(p) && exists.has(p))
      .map((file) => ({ file, viaA: coneA.get(file)!, viaB: coneB.get(file)! }))
      // Closest meeting points first: where both changes first come together.
      .sort(
        (x, y) =>
          x.viaA.length + x.viaB.length - (y.viaA.length + y.viaB.length) ||
          byString(x.file, y.file),
      ),
  };
}

export function mapBranches(repo: string, base: string, a: string, b: string) {
  const maps = { base: buildMap(repo, base), a: buildMap(repo, a), b: buildMap(repo, b) };
  return {
    ...possibleInteractions(maps.base, maps.a, maps.b),
    diffA: diffMaps(maps.base, maps.a),
    diffB: diffMaps(maps.base, maps.b),
    maps,
  };
}

export interface MeetingPoint {
  kind: 'direct' | 'data' | 'caller' | 'endpoint' | 'helper' | 'module';
  /** Where they meet: a function, a helper, a data key, or an endpoint (`POST /api/articles`). */
  at: string;
  /** The changed code on each side that reaches it. */
  a: string;
  b: string;
  /** Call path from the meeting point to each side's change, for callers. */
  viaA?: string[];
  viaB?: string[];
}
const STRENGTH: Record<MeetingPoint['kind'], number> = {
  direct: 0,
  data: 1,
  caller: 2,
  endpoint: 3,
  helper: 4,
  module: 5,
};
/**
 * Every link between the two sides, strongest first: one side's change uses the other's
 * directly; both touch the same data; a function calls into both; both use the same helper;
 * a router or index file registers both (weakest, since it registers almost everything).
 */
export function meetingPoints(r: ReturnType<typeof possibleInteractions>): MeetingPoint[] {
  const out: MeetingPoint[] = [];
  // Top-level code only counts as weak in files that register or re-export other code.
  const registry = new Set(r.registries ?? []);
  const isModule = (id: string) =>
    id.endsWith(`#${MODULE}`) && registry.has(id.slice(0, id.lastIndexOf('#')));
  for (const i of r.functionInteractions) {
    const a = i.viaA.at(-1)!,
      b = i.viaB.at(-1)!;
    const kind =
      i.viaA.length === 1 || i.viaB.length === 1
        ? 'direct'
        : isModule(i.function)
          ? 'module'
          : 'caller';
    out.push({ kind, at: i.function, a, b, viaA: i.viaA, viaB: i.viaB });
  }
  for (const l of r.sharedLinks) out.push({ kind: l.kind, at: l.via, a: l.a, b: l.b });
  // The same request runs both changes, even when only the route file ties them together.
  for (const e of r.sharedEndpoints ?? [])
    out.push({
      kind: 'endpoint',
      at: e.endpoint,
      a: e.viaA.at(-1)!,
      b: e.viaB.at(-1)!,
      viaA: e.viaA,
      viaB: e.viaB,
    });
  return out
    .map((p) =>
      // Route and index files register almost everything, so a link that only exists because
      // one side edited such top-level code is the weakest kind, not a direct use.
      (p.kind !== 'module' && p.kind !== 'endpoint' && isModule(p.a) && isModule(p.b)) ||
      (p.kind === 'direct' && (isModule(p.a) || isModule(p.b)))
        ? { ...p, kind: 'module' as const }
        : p,
    )
    .sort(
      (x, y) =>
        STRENGTH[x.kind] - STRENGTH[y.kind] ||
        (x.viaA?.length ?? 0) +
          (x.viaB?.length ?? 0) -
          ((y.viaA?.length ?? 0) + (y.viaB?.length ?? 0)) ||
        byString(x.at, y.at),
    );
}

/** The links worth showing first: the strongest kind, and for callers only the nearest ones. */
export function topPoints(points: MeetingPoint[]) {
  const shown = points.filter((p) => p.kind !== 'module');
  const first = shown.filter((p) => p.kind === shown[0]?.kind);
  const dist = (p: MeetingPoint) => (p.viaA?.length ?? 0) + (p.viaB?.length ?? 0);
  const best = Math.min(...first.map(dist));
  return first.filter((p) => dist(p) === best);
}
