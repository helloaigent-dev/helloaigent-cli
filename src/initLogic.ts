import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type StackKind = 'nextjs' | 'cloudflare-pages' | 'cloudflare-worker' | 'static';

// Shared AI-agent User-Agent classifier regex so human browser pageviews never trigger a subrequest.
export const EDGE_BOT_REGEX_SOURCE =
  'ChatGPT-User|Claude-User|Perplexity-User|MistralAI-User|Gemini-Deep-Research|Google-CloudVertexBot|' +
  'Claude-agent|ClaudeCode|OpenAI-Operator|ChatGPT-Agent|\\bManus\\b|GrokBot|xAI-Grok|' +
  'OAI-SearchBot|PerplexityBot|Claude-SearchBot|DuckAssistBot|GoogleOther|Bingbot|Applebot|' +
  'GPTBot|ClaudeBot|anthropic-ai|Google-Extended|Bytespider|\\bCCBot\\b|Meta-ExternalAgent|FacebookBot|Amazonbot';

export const STATIC_ASSET_REGEX_SOURCE =
  '^\\/(_next|assets)\\/|\\.(?:js|css|png|jpe?g|gif|svg|webp|ico|woff2?|map)$';

export interface StoredFeedCredential {
  feed_id: string;
  api: string;
  api_key?: string;
  workspace_id?: string;
  publisher_site?: string;
  claim_url?: string;
  saved_at: string;
}

export interface CredentialsFile {
  default_feed?: string;
  feeds: Record<string, StoredFeedCredential>;
}

export interface InitScaffoldInput {
  cwd: string;
  stack: StackKind;
  publicDirArg?: string;
  apiBase: string;
  feedId: string;
  publisherName: string;
  title: string;
  site: string;
  description: string;
  discoveryDoc: Record<string, unknown>;
  ingestToken: string;
  force?: boolean;
}

export interface InitScaffoldResult {
  stack: StackKind;
  publicDir: string;
  wellKnownPath: string;
  wellKnownWritten: boolean;
  wellKnownMergeRequired: boolean;
  wellKnownSnippet: string;
  llmsTxtPath: string;
  llmsTxtWritten: boolean;
  llmsTxtMergeRequired: boolean;
  llmsTxtSnippet: string;
  middlewarePath: string | null;
  middlewareWritten: boolean;
  mergeRequired: boolean;
  middlewareSnippet: string;
  headTags: string;
}

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function pathExistsOrSymlink(p: string): boolean {
  return lstatOrNull(p) !== null;
}

function hasAnyFile(cwd: string, names: string[]): boolean {
  return names.some((name) => existsSync(join(cwd, name)));
}

function isWranglerPagesProject(cwd: string): boolean {
  for (const name of ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) {
    const full = join(cwd, name);
    if (!existsSync(full)) continue;
    try {
      const content = readFileSync(full, 'utf8');
      if (/pages_build_output_dir/.test(content)) return true;
    } catch {
      // ignore unreadable config
    }
  }
  return (
    hasAnyFile(cwd, ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']) &&
    existsSync(join(cwd, 'functions'))
  );
}

/**
 * Validate that an API base URL is a clean bare origin (`https://...` or `http://...`)
 * with no path, query, fragment, or userinfo so it cannot inject code into generated files.
 */
export function validateApiOrigin(rawApi: string): string {
  const trimmed = rawApi.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`--api must be a valid http(s) origin (got "${rawApi}")`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`--api must use http:// or https:// (got "${rawApi}")`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('--api must not contain credentials (userinfo)');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(
      `--api must be a bare origin with no path, query, or fragment (got "${rawApi}")`,
    );
  }
  if (parsed.origin.toLowerCase() !== trimmed.toLowerCase()) {
    throw new Error(`--api must be a canonical origin (got "${rawApi}")`);
  }
  return parsed.origin;
}

/**
 * Auto-detect the target web stack from config files in `cwd`.
 */
export function detectStack(cwd: string): StackKind {
  if (hasAnyFile(cwd, ['next.config.ts', 'next.config.mjs', 'next.config.js', 'next.config.cjs'])) {
    return 'nextjs';
  }
  if (
    hasAnyFile(cwd, [
      'astro.config.mjs',
      'astro.config.ts',
      'astro.config.js',
      'astro.config.cjs',
    ]) ||
    isWranglerPagesProject(cwd)
  ) {
    return 'cloudflare-pages';
  }
  if (hasAnyFile(cwd, ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'])) {
    return 'cloudflare-worker';
  }
  return 'static';
}

/**
 * Assert that `targetPath` stays strictly inside `cwd` AND that neither
 * `targetPath` itself nor any existing intermediate directory under `cwd` is a
 * symlink (prevents writing outside the repo via planted or dangling symlinks).
 */
export function assertSafeWritePath(cwd: string, targetPath: string): void {
  const base = resolve(cwd);
  const target = resolve(targetPath);
  const rel = relative(base, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`target path (${targetPath}) must stay inside the current repository`);
  }

  const realBase = realpathSync(base);
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  let cursor = base;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    const st = lstatOrNull(cursor);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw new Error(
        `refusing to follow symlink inside repository: ${relative(base, cursor) || cursor}`,
      );
    }
    const realCursor = realpathSync(cursor);
    const realRel = relative(realBase, realCursor);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error(`target path (${targetPath}) resolves outside the current repository`);
    }
  }
}

/**
 * Resolve `--public-dir` safely inside `cwd`, rejecting path traversal or
 * symlinks that escape the repository root.
 */
export function resolveSafePublicDir(cwd: string, stack: StackKind, publicDirArg?: string): string {
  const base = resolve(cwd);
  const chosen =
    publicDirArg !== undefined && publicDirArg.trim() !== ''
      ? publicDirArg.trim()
      : stack === 'nextjs' || stack === 'cloudflare-pages' || existsSync(join(base, 'public'))
        ? 'public'
        : '.';

  if (chosen.includes('\0')) {
    throw new Error('--public-dir must not contain null bytes');
  }
  if (isAbsolute(chosen)) {
    const relAbs = relative(base, resolve(chosen));
    if (relAbs.startsWith('..') || isAbsolute(relAbs)) {
      throw new Error(`--public-dir (${chosen}) must stay inside the current repository`);
    }
  }

  const target = resolve(base, chosen);
  const rel = relative(base, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`--public-dir (${chosen}) must stay inside the current repository`);
  }

  if (existsSync(base)) {
    assertSafeWritePath(base, target);
  }

  return target;
}

/**
 * Strip live-status fields (`verified`, `verified_host`) before writing a static
 * `/.well-known/hello-aigent.json` into a site repo so the site does not serve a
 * frozen `"verified": false` after `verify-site` passes.
 */
export function stripStaticDiscoveryFields(doc: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...doc };
  if (Array.isArray(doc.feeds)) {
    clone.feeds = doc.feeds.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const {
        verified: _verified,
        verified_host: _verifiedHost,
        ...rest
      } = entry as Record<string, unknown>;
      return rest;
    });
  }
  return clone;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeLine(value: string): string {
  return value
    .replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeFeedId(feedId: string): string {
  return sanitizeLine(feedId).replace(/[^a-zA-Z0-9._-]/g, '');
}

/**
 * Build declarative `/llms.txt` content for the publisher's site root,
 * linking Door 1 (`offers_url`), Door 2 (`conversations`), Door 3 (`mcp_url`),
 * and discovery (`/.well-known/hello-aigent.json`).
 */
export function buildSiteLlmsTxt(input: {
  publisherName: string;
  title: string;
  site: string;
  description: string;
  feedId: string;
  apiBase: string;
}): string {
  const api = validateApiOrigin(input.apiBase);
  const site = sanitizeLine(input.site);
  const publisherName = sanitizeLine(input.publisherName);
  const title = sanitizeLine(input.title);
  const description = sanitizeLine(input.description);
  const cleanFeedId = sanitizeFeedId(input.feedId);
  const encodedFeedId = encodeURIComponent(cleanFeedId);

  return [
    `# ${publisherName} — ${title}`,
    ``,
    `> ${description}`,
    ``,
    `## Overview`,
    ``,
    `- Publisher: ${publisherName}`,
    `- Website: ${site}`,
    `- Feed ID: ${cleanFeedId}`,
    ``,
    `## Machine-readable endpoints`,
    ``,
    `- Local discovery document: /.well-known/hello-aigent.json`,
    `- Hosted discovery document (Ed25519 key & endpoints): ${api}/v0/feeds/${encodedFeedId}/discovery.json`,
    `- Live declarative summary: ${api}/v0/feeds/${encodedFeedId}/llms.txt`,
    `- Current signed offers (JSON): ${api}/v0/feeds/${encodedFeedId}/offers`,
    `- Agent inquiry endpoint (HTTP POST JSON, no signup): ${api}/v0/feeds/${encodedFeedId}/conversations`,
    `- Remote MCP endpoint (Streamable HTTP): ${api}/mcp/${encodedFeedId}`,
    ``,
  ].join('\n');
}

export function buildHeadTags(publisherName: string): string {
  const safeName = escapeHtmlAttr(sanitizeLine(publisherName));
  return [
    `<link rel="agent-feed" type="application/hello-aigent+json" href="/.well-known/hello-aigent.json" title="${safeName} — agent feed" />`,
    `<link rel="alternate" type="text/markdown" href="/llms.txt" title="${safeName} — AI guide" />`,
  ].join('\n');
}

/**
 * Build edge telemetry middleware for the detected stack.
 * Uses only the write-only `hai_...` ingest token (preferring `HELLOAIGENT_INGEST_KEY`
 * from host env so it can be rotated without a code change) — NEVER embeds `hak_` or
 * `publisher_` secrets.
 */
export function buildMiddlewareSnippet(
  stack: StackKind,
  apiBase: string,
  ingestToken: string,
): string {
  const origin = validateApiOrigin(apiBase);
  const telemetryEndpointLiteral = JSON.stringify(`${origin}/v0/telemetry/hit`);
  const safeTokenLiteral = JSON.stringify(ingestToken.replace(/[^a-zA-Z0-9_-]/g, ''));
  const botLiteral = `/${EDGE_BOT_REGEX_SOURCE}/i`;
  const staticLiteral = `/${STATIC_ASSET_REGEX_SOURCE}/i`;

  if (stack === 'nextjs') {
    return [
      `// Hello Aigent edge telemetry middleware — human pageviews and static assets make zero subrequests.`,
      `// Set HELLOAIGENT_INGEST_KEY in your host environment to rotate the write-only tracking key without redeploying.`,
      `import { NextResponse, type NextRequest, type NextFetchEvent } from 'next/server';`,
      ``,
      `const AI_AGENT_RE = ${botLiteral};`,
      `const STATIC_RE = ${staticLiteral};`,
      `const EXCLUDE_PREFIXES = ['/account', '/admin', '/api', '/checkout', '/billing', '/login'];`,
      `const INGEST_KEY = process.env.HELLOAIGENT_INGEST_KEY || ${safeTokenLiteral};`,
      ``,
      `export function middleware(request: NextRequest, event: NextFetchEvent) {`,
      `  const ua = request.headers.get('user-agent') || '';`,
      `  const path = request.nextUrl.pathname;`,
      `  const excluded = EXCLUDE_PREFIXES.some((p) => path === p || path.startsWith(p + '/'));`,
      `  if (INGEST_KEY && !excluded && !STATIC_RE.test(path) && AI_AGENT_RE.test(ua)) {`,
      `    event.waitUntil(`,
      `      fetch(${telemetryEndpointLiteral}, {`,
      `        method: 'POST',`,
      `        headers: {`,
      `          'content-type': 'application/json',`,
      `          'x-ha-ingest-key': INGEST_KEY,`,
      `        },`,
      `        body: JSON.stringify({ path, user_agent: ua }),`,
      `      }).catch(() => {}),`,
      `    );`,
      `  }`,
      `  return NextResponse.next();`,
      `}`,
      ``,
      `export const config = {`,
      `  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\\\.(?:js|css|png|jpg|jpeg|gif|svg|webp|ico|woff2?|map)$).*)'],`,
      `};`,
      ``,
    ].join('\n');
  }

  if (stack === 'cloudflare-pages') {
    return [
      `// Hello Aigent Cloudflare Pages middleware — human pageviews and static assets make zero subrequests.`,
      `// Set HELLOAIGENT_INGEST_KEY in Pages environment variables to rotate the write-only tracking key without redeploying.`,
      `const AI_AGENT_RE = ${botLiteral};`,
      `const STATIC_RE = ${staticLiteral};`,
      `const EXCLUDE_PREFIXES = ['/account', '/admin', '/api', '/checkout', '/billing', '/login'];`,
      ``,
      `export async function onRequest(context) {`,
      `  const { request, env } = context;`,
      `  const ua = request.headers.get('user-agent') || '';`,
      `  const path = new URL(request.url).pathname;`,
      `  const ingestKey = env?.HELLOAIGENT_INGEST_KEY || ${safeTokenLiteral};`,
      `  const excluded = EXCLUDE_PREFIXES.some((p) => path === p || path.startsWith(p + '/'));`,
      `  if (ingestKey && !excluded && !STATIC_RE.test(path) && AI_AGENT_RE.test(ua)) {`,
      `    context.waitUntil(`,
      `      fetch(${telemetryEndpointLiteral}, {`,
      `        method: 'POST',`,
      `        headers: {`,
      `          'content-type': 'application/json',`,
      `          'x-ha-ingest-key': ingestKey,`,
      `        },`,
      `        body: JSON.stringify({ path, user_agent: ua }),`,
      `      }).catch(() => {}),`,
      `    );`,
      `  }`,
      `  return context.next();`,
      `}`,
      ``,
    ].join('\n');
  }

  return [
    `// Hello Aigent Cloudflare Worker middleware — human pageviews and static assets make zero subrequests.`,
    `// Set HELLOAIGENT_INGEST_KEY in Worker vars to rotate the write-only tracking key without redeploying.`,
    `const AI_AGENT_RE = ${botLiteral};`,
    `const STATIC_RE = ${staticLiteral};`,
    `const EXCLUDE_PREFIXES = ['/account', '/admin', '/api', '/checkout', '/billing', '/login'];`,
    ``,
    `export default {`,
    `  async fetch(request, env, ctx) {`,
    `    const ua = request.headers.get('user-agent') || '';`,
    `    const path = new URL(request.url).pathname;`,
    `    const ingestKey = env?.HELLOAIGENT_INGEST_KEY || ${safeTokenLiteral};`,
    `    const excluded = EXCLUDE_PREFIXES.some((p) => path === p || path.startsWith(p + '/'));`,
    `    if (ingestKey && !excluded && !STATIC_RE.test(path) && AI_AGENT_RE.test(ua)) {`,
    `      ctx.waitUntil(`,
    `        fetch(${telemetryEndpointLiteral}, {`,
    `          method: 'POST',`,
    `          headers: {`,
    `            'content-type': 'application/json',`,
    `            'x-ha-ingest-key': ingestKey,`,
    `          },`,
    `          body: JSON.stringify({ path, user_agent: ua }),`,
    `        }).catch(() => {}),`,
    `      );`,
    `    }`,
    `    return fetch(request);`,
    `  },`,
    `};`,
    ``,
  ].join('\n');
}

function findExistingMiddleware(cwd: string, stack: StackKind): string | null {
  const candidates =
    stack === 'nextjs'
      ? [
          'middleware.ts',
          'middleware.js',
          'middleware.mjs',
          'middleware.tsx',
          'src/middleware.ts',
          'src/middleware.js',
          'src/middleware.mjs',
          'src/middleware.tsx',
          'proxy.ts',
          'proxy.js',
          'proxy.mjs',
          'src/proxy.ts',
          'src/proxy.js',
          'src/proxy.mjs',
        ]
      : stack === 'cloudflare-pages'
        ? [
            'functions/_middleware.js',
            'functions/_middleware.ts',
            'functions/_middleware.mjs',
            'src/middleware.ts',
            'src/middleware.js',
            'src/middleware.mjs',
          ]
        : stack === 'cloudflare-worker'
          ? [
              'src/ha-telemetry-worker.js',
              'src/ha-telemetry-worker.ts',
              'src/ha-telemetry-worker.mjs',
            ]
          : [];

  for (const rel of candidates) {
    const full = join(cwd, rel);
    if (pathExistsOrSymlink(full)) return full;
  }
  return null;
}

function defaultMiddlewarePath(cwd: string, stack: StackKind): string | null {
  if (stack === 'nextjs') {
    const useSrc = existsSync(join(cwd, 'src', 'app')) || existsSync(join(cwd, 'src', 'pages'));
    return join(cwd, useSrc ? 'src/middleware.ts' : 'middleware.ts');
  }
  if (stack === 'cloudflare-pages') {
    return join(cwd, 'functions/_middleware.js');
  }
  if (stack === 'cloudflare-worker') {
    return join(cwd, 'src/ha-telemetry-worker.js');
  }
  return null;
}

/**
 * Write site discovery + llms.txt + non-destructive middleware files.
 * - NEVER follows symlinks outside or inside the repo for write targets.
 * - NEVER overwrites an existing middleware file.
 * - NEVER overwrites a hand-written llms.txt or a different feed's discovery file unless `force: true`.
 * - NEVER writes workspace API keys (`hak_`) or publisher tokens (`publisher_`) into the repository.
 */
export function scaffoldSiteFiles(input: InitScaffoldInput): InitScaffoldResult {
  const apiOrigin = validateApiOrigin(input.apiBase);
  const cleanFeedId = sanitizeFeedId(input.feedId);
  const publicDir = resolveSafePublicDir(input.cwd, input.stack, input.publicDirArg);
  const wellKnownDir = join(publicDir, '.well-known');
  const wellKnownPath = join(wellKnownDir, 'hello-aigent.json');
  const llmsTxtPath = join(publicDir, 'llms.txt');

  // Verify every write target and ancestor before creating or writing any file.
  assertSafeWritePath(input.cwd, wellKnownPath);
  assertSafeWritePath(input.cwd, llmsTxtPath);

  const cleanedDiscovery = stripStaticDiscoveryFields(input.discoveryDoc);
  const wellKnownSnippet = JSON.stringify(cleanedDiscovery, null, 2) + '\n';
  let wellKnownWritten = false;
  let wellKnownMergeRequired = false;

  if (existsSync(wellKnownPath) && !input.force) {
    const existingRaw = readFileSync(wellKnownPath, 'utf8');
    if (existingRaw === wellKnownSnippet) {
      wellKnownWritten = false;
    } else {
      wellKnownMergeRequired = true;
    }
  } else {
    mkdirSync(wellKnownDir, { recursive: true });
    writeFileSync(wellKnownPath, wellKnownSnippet, 'utf8');
    wellKnownWritten = true;
  }

  const llmsTxtSnippet = buildSiteLlmsTxt({
    publisherName: input.publisherName,
    title: input.title,
    site: input.site,
    description: input.description,
    feedId: cleanFeedId,
    apiBase: apiOrigin,
  });
  let llmsTxtWritten = false;
  let llmsTxtMergeRequired = false;

  if (existsSync(llmsTxtPath) && !input.force) {
    const existingLlms = readFileSync(llmsTxtPath, 'utf8');
    if (existingLlms === llmsTxtSnippet) {
      llmsTxtWritten = false;
    } else {
      llmsTxtMergeRequired = true;
    }
  } else {
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(llmsTxtPath, llmsTxtSnippet, 'utf8');
    llmsTxtWritten = true;
  }

  const middlewareSnippet = buildMiddlewareSnippet(input.stack, apiOrigin, input.ingestToken);
  const headTags = buildHeadTags(input.publisherName);

  const existingMiddleware = findExistingMiddleware(input.cwd, input.stack);
  if (existingMiddleware) {
    // Reject planted/dangling symlink at an existing middleware candidate.
    assertSafeWritePath(input.cwd, existingMiddleware);
    return {
      stack: input.stack,
      publicDir,
      wellKnownPath,
      wellKnownWritten,
      wellKnownMergeRequired,
      wellKnownSnippet,
      llmsTxtPath,
      llmsTxtWritten,
      llmsTxtMergeRequired,
      llmsTxtSnippet,
      middlewarePath: existingMiddleware,
      middlewareWritten: false,
      mergeRequired: true,
      middlewareSnippet,
      headTags,
    };
  }

  const targetMiddleware = defaultMiddlewarePath(input.cwd, input.stack);
  if (!targetMiddleware) {
    return {
      stack: input.stack,
      publicDir,
      wellKnownPath,
      wellKnownWritten,
      wellKnownMergeRequired,
      wellKnownSnippet,
      llmsTxtPath,
      llmsTxtWritten,
      llmsTxtMergeRequired,
      llmsTxtSnippet,
      middlewarePath: null,
      middlewareWritten: false,
      mergeRequired: false,
      middlewareSnippet,
      headTags,
    };
  }

  assertSafeWritePath(input.cwd, targetMiddleware);
  mkdirSync(dirname(targetMiddleware), { recursive: true });
  writeFileSync(targetMiddleware, middlewareSnippet, 'utf8');

  return {
    stack: input.stack,
    publicDir,
    wellKnownPath,
    wellKnownWritten,
    wellKnownMergeRequired,
    wellKnownSnippet,
    llmsTxtPath,
    llmsTxtWritten,
    llmsTxtMergeRequired,
    llmsTxtSnippet,
    middlewarePath: targetMiddleware,
    middlewareWritten: true,
    mergeRequired: false,
    middlewareSnippet,
    headTags,
  };
}

export function defaultConfigDir(): string {
  return process.env.HELLOAIGENT_CONFIG_DIR ?? join(homedir(), '.config', 'helloaigent');
}

export function credentialsFilePath(configDir?: string): string {
  return join(configDir ?? defaultConfigDir(), 'credentials.json');
}

export function loadLocalCredentials(configDir?: string): CredentialsFile {
  const file = credentialsFilePath(configDir);
  const st = lstatOrNull(file);
  if (!st) return { feeds: {} };
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to read symlinked credentials file: ${file}`);
  }
  const raw = readFileSync(file, 'utf8');
  let parsed: Partial<CredentialsFile>;
  try {
    parsed = JSON.parse(raw) as Partial<CredentialsFile>;
  } catch {
    throw new Error(
      `credentials file ${file} contains invalid JSON — fix or remove it before retrying`,
    );
  }
  return {
    default_feed: typeof parsed.default_feed === 'string' ? parsed.default_feed : undefined,
    feeds:
      parsed.feeds && typeof parsed.feeds === 'object'
        ? (parsed.feeds as Record<string, StoredFeedCredential>)
        : {},
  };
}

/**
 * Find an existing stored credential matching the same API origin and publisher site
 * origin so repeated `helloaigent init` runs are idempotent by default.
 */
export function findStoredFeedBySite(
  creds: CredentialsFile,
  apiOrigin: string,
  siteUrl: string,
): StoredFeedCredential | undefined {
  let targetSiteOrigin: string;
  try {
    targetSiteOrigin = new URL(siteUrl).origin.toLowerCase();
  } catch {
    return undefined;
  }
  const targetApi = apiOrigin.replace(/\/+$/, '').toLowerCase();
  for (const entry of Object.values(creds.feeds)) {
    if (!entry?.feed_id || !entry.publisher_site || !entry.api) continue;
    try {
      const entrySiteOrigin = new URL(entry.publisher_site).origin.toLowerCase();
      if (
        entry.api.replace(/\/+$/, '').toLowerCase() === targetApi &&
        entrySiteOrigin === targetSiteOrigin
      ) {
        return entry;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Persist credentials to local untracked state (`~/.config/helloaigent/credentials.json`
 * with `0700` dir and `0600` file permissions). Never writes into the git repository
 * and refuses symlinked credentials files.
 */
export function saveLocalCredentials(entry: StoredFeedCredential, configDir?: string): string {
  const dir = configDir ?? defaultConfigDir();
  const file = join(dir, 'credentials.json');
  const dirStat = lstatOrNull(dir);
  if (dirStat?.isSymbolicLink()) {
    throw new Error(`refusing to write into symlinked config directory: ${dir}`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows / restricted FS fallback
  }
  const fileStat = lstatOrNull(file);
  if (fileStat?.isSymbolicLink()) {
    throw new Error(`refusing to write to symlinked credentials file: ${file}`);
  }
  const existing = loadLocalCredentials(dir);
  existing.default_feed = entry.feed_id;
  existing.feeds[entry.feed_id] = entry;
  writeFileSync(file, JSON.stringify(existing, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows / restricted FS fallback
  }
  return file;
}
