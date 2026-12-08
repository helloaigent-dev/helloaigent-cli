#!/usr/bin/env node
// Hello Aigent publisher CLI. A thin, dependency-free wrapper over the /v0
// publisher API (POST /v0/provision, POST /v0/feeds, GET /v0/feeds,
// GET .../discovery.json, POST .../verify-site, PATCH .../inbox-config,
// POST /v0/publish, GET .../health). Built so a publisher — or their coding
// agent — can set up and run the whole loop from a terminal with no UI.
//
// Config (flags win over env, then ~/.config/helloaigent/credentials.json):
//   --api         / HELLOAIGENT_API          API base (default https://api.helloaigent.dev)
//   --api-key     / HELLOAIGENT_API_KEY      workspace API key (hak_...) — preferred over admin token
//   --admin-token / HELLOAIGENT_ADMIN_TOKEN  admin token — alternative to --api-key (ops/dogfood only)
//   --token       / HELLOAIGENT_TOKEN        publish token (a feed's own publisher token); falls back
//                                            to --api-key / HELLOAIGENT_API_KEY / stored credentials

import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import {
  credentialsFilePath,
  detectStack,
  findStoredFeedBySite,
  loadLocalCredentials,
  resolveSafePublicDir,
  sanitizeFeedId,
  saveLocalCredentials,
  scaffoldSiteFiles,
  validateApiOrigin,
  type StackKind,
  type StoredFeedCredential,
} from './initLogic.js';

const DEFAULT_API = 'https://api.helloaigent.dev';
const VALID_STACKS = new Set(['auto', 'nextjs', 'cloudflare-pages', 'cloudflare-worker', 'static']);

type Flags = Record<string, string | boolean | string[]>;

function parseArgs(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  const set = (key: string, value: string | boolean) => {
    const existing = flags[key];
    if (existing === undefined) {
      flags[key] = value;
    } else if (typeof value === 'string') {
      // Repeated flag (e.g. --action …  --action …) accumulates into an array.
      flags[key] = [...(Array.isArray(existing) ? existing : [String(existing)]), value];
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const raw = a.slice(2);
      const eq = raw.indexOf('=');
      if (eq > 0) {
        set(raw.slice(0, eq), raw.slice(eq + 1));
        continue;
      }
      const key = raw;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        set(key, true);
      } else {
        set(key, next);
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function assertAllowedFlags(flags: Flags, allowed: readonly string[], cmdLabel: string): void {
  const allowSet = new Set(allowed);
  const unknown = Object.keys(flags).filter((k) => !allowSet.has(k));
  if (unknown.length > 0) {
    die(
      `unknown flag${unknown.length > 1 ? 's' : ''} for \`helloaigent ${cmdLabel}\`: ${unknown.map((k) => `--${k}`).join(', ')} (run \`helloaigent help\` to see valid flags)`,
    );
  }
}

function assertNoExtraArgs(extra: string[], cmdLabel: string): void {
  if (extra.length > 0) {
    die(
      `unexpected argument${extra.length > 1 ? 's' : ''} for \`helloaigent ${cmdLabel}\`: ${extra.join(' ')} (flags must use double-dash \`--flag value\`; run \`helloaigent help\`)`,
    );
  }
}

function str(flags: Flags, key: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[v.length - 1]; // last wins for scalar reads
  return undefined;
}

function die(message: string): never {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

function normalizeOrigin(url: string): string {
  return url.replace(/\/+$/, '');
}

function getStoredEntry(feedId?: string): StoredFeedCredential | undefined {
  const creds = loadLocalCredentials();
  const key = feedId ?? creds.default_feed;
  return key ? creds.feeds[key] : undefined;
}

function apiBase(flags: Flags, feedId?: string): string {
  const explicit = str(flags, 'api') ?? process.env.HELLOAIGENT_API;
  if (explicit) return normalizeOrigin(explicit);
  const stored = getStoredEntry(feedId);
  if (stored?.api) return normalizeOrigin(stored.api);
  return DEFAULT_API;
}

function storedKeyForApi(targetApi: string, feedId?: string): string | undefined {
  const creds = loadLocalCredentials();
  const normalizedTarget = normalizeOrigin(targetApi);
  // First try exact feed entry (or default_feed).
  const preferredKey = feedId ?? creds.default_feed;
  const preferred = preferredKey ? creds.feeds[preferredKey] : undefined;
  if (preferred?.api_key && normalizeOrigin(preferred.api) === normalizedTarget) {
    return preferred.api_key;
  }
  // Fallback: another feed in the same workspace stored for the exact same API origin.
  for (const entry of Object.values(creds.feeds)) {
    if (entry?.api_key && normalizeOrigin(entry.api) === normalizedTarget) {
      return entry.api_key;
    }
  }
  return undefined;
}

class CliHttpError extends Error {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly code?: string;
  readonly hint?: string;
  readonly retryAfter?: string;
  readonly provisionUrl?: string;
  readonly upgradeUrl?: string;

  constructor(opts: {
    method: string;
    url: string;
    status: number;
    message: string;
    code?: string;
    hint?: string;
    retryAfter?: string;
    provisionUrl?: string;
    upgradeUrl?: string;
  }) {
    super(opts.message);
    this.name = 'CliHttpError';
    this.method = opts.method;
    this.url = opts.url;
    this.status = opts.status;
    this.code = opts.code;
    this.hint = opts.hint;
    this.retryAfter = opts.retryAfter;
    this.provisionUrl = opts.provisionUrl;
    this.upgradeUrl = opts.upgradeUrl;
  }
}

function formatCliError(err: unknown): string {
  if (!(err instanceof CliHttpError)) {
    return err instanceof Error ? err.message : String(err);
  }
  const lines = [`${err.method} ${err.url} → ${err.status}: ${err.message}`];
  if (err.hint) lines.push(`  hint: ${err.hint}`);
  if (err.status === 401) {
    lines.push(
      '  auth: pass --api-key <hak_...> (or set HELLOAIGENT_API_KEY); if your provisional key expired or was rotated on claim, pass your new owner key or run `helloaigent init --force-new`.',
    );
  }
  if (err.status === 402 && err.upgradeUrl) {
    lines.push(`  upgrade: ${err.upgradeUrl}`);
  }
  if (err.status === 429 && err.retryAfter) {
    lines.push(`  retry-after: ${err.retryAfter}s`);
  }
  return lines.join('\n');
}

async function call(
  method: string,
  url: string,
  token: string | undefined,
  body?: unknown,
): Promise<any> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new CliHttpError({
      method,
      url,
      status: res.status,
      message: `non-JSON response: ${text.slice(0, 200)}`,
    });
  }
  if (!res.ok) {
    const errObj = parsed?.error ?? {};
    const msg = typeof errObj.message === 'string' ? errObj.message : JSON.stringify(parsed);
    const upgradeOpts = errObj.upgrade_options;
    throw new CliHttpError({
      method,
      url,
      status: res.status,
      message: msg,
      code: typeof errObj.code === 'string' ? errObj.code : undefined,
      hint: typeof errObj.hint === 'string' ? errObj.hint : undefined,
      retryAfter: res.headers.get('retry-after') ?? undefined,
      provisionUrl: typeof errObj.provision_url === 'string' ? errObj.provision_url : undefined,
      upgradeUrl:
        typeof upgradeOpts?.checkout_url === 'string'
          ? upgradeOpts.checkout_url
          : typeof upgradeOpts?.console_url === 'string'
            ? upgradeOpts.console_url
            : undefined,
    });
  }
  return parsed;
}

const USAGE = `Hello Aigent publisher CLI

Usage:
  helloaigent init          --site <url> --title <t> --publisher <name> --description <d>
                            [--topics a,b,c] [--id <slug>]
                            [--stack auto|nextjs|cloudflare-pages|cloudflare-worker|static]
                            [--public-dir <dir>] [--force] [--force-new] [--json]
                            Zero-login setup: provisions a workspace (or reuses an existing
                            local feed for the same --site, or uses --api-key), saves
                            credentials to ~/.config/helloaigent/credentials.json (0600),
                            writes /.well-known/hello-aigent.json + /llms.txt + edge telemetry
                            middleware (never overwriting existing customer files), and outputs
                            <head> tags + claim URL.
  helloaigent verify        [--feed <id>] [--site <url>] [--json]
                            Verifies /.well-known/hello-aigent.json + <head> tag + /llms.txt
                            reachability on the live site (exits 1 if any check fails).
  helloaigent inbox enable  [--feed <id>] [--webhook-url <url>] [--alert-email <email>] [--json]
                            Enables Talk (inbound agent inbox + Remote MCP) for a verified feed.
  helloaigent inbox disable [--feed <id>] [--json]
  helloaigent inbox status  [--feed <id>] [--json]
  helloaigent billing upgrade [--json]
                            Creates a Stripe Checkout link to upgrade a claimed workspace to Pro ($49/mo).
  helloaigent billing portal [--json]
                            Prints the Console billing URL (managing payment methods/cancellation requires console sign-in).
  helloaigent feed create   --title <t> --publisher <name> --site <url> --description <d>
                            [--topics a,b,c] [--id <slug>]   (needs a workspace API key or admin token)
  helloaigent feed list                                       (needs a workspace API key or admin token)
  helloaigent feed discovery <feed-id> [--out <file>]         (public)
  helloaigent publish       --feed <id> --type <offer|announcement|restock|content>
                            [--audience <public|subscribers_only>]
                            --title <t> --summary <s> (--body <md> | --body-file <path>)
                            [--data <json>] [--action <json> ...]   (needs publish token,
                            or a workspace API key for a feed you own)
  helloaigent health <feed-id>                                (public) discovery reachable,
                            key present, schema sanity — exits 1 if degraded

Auth (flags override env, then ~/.config/helloaigent/credentials.json):
  --api <url>            API base            (env HELLOAIGENT_API, default ${DEFAULT_API})
  --api-key <key>        workspace API key   (env HELLOAIGENT_API_KEY, a hak_... key)
  --admin-token <tok>    admin token, ops/dogfood only (env HELLOAIGENT_ADMIN_TOKEN)
  --token <tok>          publish             (env HELLOAIGENT_TOKEN; falls back to --api-key)

Examples:
  helloaigent init --site https://acme.example --title "Acme Roast Drops" \\
    --publisher "Acme Coffee" --description "Restocks & offers" --topics restocks,offers
  helloaigent verify
  helloaigent inbox enable
  helloaigent publish --feed acme-roast-drops --type restock \\
    --title "Yirgacheffe back in stock" --summary "Agent-exclusive early access" \\
    --body "# Back in stock" --data '{"sku":"ETH-YIRG"}'
`;

function explicitApiKey(flags: Flags): string | undefined {
  return str(flags, 'api-key') ?? process.env.HELLOAIGENT_API_KEY;
}

function consoleCredential(flags: Flags, targetApi: string, feedId?: string): string {
  const key = explicitApiKey(flags);
  if (key) return key;
  const admin = str(flags, 'admin-token') ?? process.env.HELLOAIGENT_ADMIN_TOKEN;
  if (admin) return admin;
  const saved = storedKeyForApi(targetApi, feedId);
  if (saved) return saved;
  die(
    'a credential is required — run `helloaigent init`, or pass --api-key / --admin-token (or set HELLOAIGENT_API_KEY)',
  );
}

function publishToken(flags: Flags, targetApi: string, feedId?: string): string {
  const t =
    str(flags, 'token') ??
    process.env.HELLOAIGENT_TOKEN ??
    explicitApiKey(flags) ??
    storedKeyForApi(targetApi, feedId);
  if (!t) {
    die(
      'publish token required — pass --token/--api-key, set HELLOAIGENT_TOKEN/HELLOAIGENT_API_KEY, or run `helloaigent init`',
    );
  }
  return t;
}

function extractFeedField(out: any, key: string): string | undefined {
  if (out?.feed && typeof out.feed === 'object' && typeof out.feed[key] === 'string') {
    return out.feed[key];
  }
  if (typeof out?.[key] === 'string') {
    return out[key];
  }
  return undefined;
}

async function init(flags: Flags): Promise<void> {
  const site = str(flags, 'site') ?? die('--site is required (e.g. https://yoursite.example)');
  const title = str(flags, 'title') ?? die('--title is required');
  const publisher = str(flags, 'publisher') ?? die('--publisher is required');
  const description = str(flags, 'description') ?? die('--description is required');
  const stackArg = str(flags, 'stack') ?? 'auto';
  if (!VALID_STACKS.has(stackArg)) {
    die(`--stack must be one of: ${[...VALID_STACKS].join(', ')}`);
  }

  const base = validateApiOrigin(str(flags, 'api') ?? process.env.HELLOAIGENT_API ?? DEFAULT_API);
  const cwd = process.cwd();
  const stack: StackKind = stackArg === 'auto' ? detectStack(cwd) : (stackArg as StackKind);
  const publicDirArg = str(flags, 'public-dir');
  // Validate path containment before making any network calls.
  resolveSafePublicDir(cwd, stack, publicDirArg);

  const topicsRaw = str(flags, 'topics');
  const topics = topicsRaw
    ? topicsRaw
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
  const id = str(flags, 'id');
  const force = Boolean(flags.force);
  const forceNew = Boolean(flags['force-new']);

  const body: Record<string, unknown> = {
    publisher_name: publisher,
    publisher_site: site,
    title,
    description,
  };
  if (topics?.length) body.topics = topics;
  if (id) body.id = id;

  const existingKey = explicitApiKey(flags);
  const adminToken = str(flags, 'admin-token') ?? process.env.HELLOAIGENT_ADMIN_TOKEN;

  let provisioned = false;
  let reused = false;
  let feedId: string;
  let workspaceId: string | undefined;
  let discoveryUrl: string;
  let ingestToken = '';
  let claimUrl: string | undefined;
  let savedApiKey: string | undefined = existingKey;
  let credsPath: string;

  // S2: idempotency — if local credentials already hold a feed for the same API
  // origin + site origin (and caller did not pass --force-new or an explicit key),
  // reuse it instead of minting an orphan provisional workspace.
  const localCreds = loadLocalCredentials();
  const existingLocal =
    !existingKey && !adminToken && !forceNew
      ? findStoredFeedBySite(localCreds, base, site)
      : undefined;

  if (existingLocal && (!id || existingLocal.feed_id === id)) {
    reused = true;
    feedId = sanitizeFeedId(existingLocal.feed_id);
    workspaceId = existingLocal.workspace_id;
    claimUrl = existingLocal.claim_url;
    savedApiKey = existingLocal.api_key;
    discoveryUrl = `${base}/v0/feeds/${encodeURIComponent(feedId)}/discovery.json`;
    credsPath = credentialsFilePath();
    if (savedApiKey) {
      try {
        const listed = await call('GET', `${base}/v0/feeds`, savedApiKey);
        const match = (listed?.feeds ?? []).find((f: any) => f?.id === feedId);
        if (typeof match?.ingest_token === 'string') ingestToken = match.ingest_token;
        if (typeof match?.discovery_url === 'string') discoveryUrl = match.discovery_url;
      } catch (err) {
        if (err instanceof CliHttpError && err.status === 401) {
          die(
            `stored API key for feed "${feedId}" is no longer valid (workspace may have been claimed or expired). ` +
              `Pass --api-key <new_hak_key> to use your claimed workspace, or --force-new to provision a fresh provisional workspace.`,
          );
        }
        // Network or transient upstream error — fall through to discovery GET below.
      }
    }
  } else if (existingKey || adminToken) {
    const out = await call('POST', `${base}/v0/feeds`, existingKey ?? adminToken, body);
    const rawId = extractFeedField(out, 'feed_id') ?? extractFeedField(out, 'id');
    const rawDiscovery = extractFeedField(out, 'discovery_url');
    if (!rawId || !rawDiscovery) {
      die('unexpected /v0/feeds response: missing feed_id or discovery_url');
    }
    feedId = sanitizeFeedId(rawId);
    discoveryUrl = rawDiscovery;
    ingestToken = extractFeedField(out, 'ingest_token') ?? '';
    credsPath = saveLocalCredentials({
      feed_id: feedId,
      api: base,
      api_key: savedApiKey,
      workspace_id: workspaceId,
      publisher_site: site,
      claim_url: claimUrl,
      saved_at: new Date().toISOString(),
    });
  } else {
    const out = await call('POST', `${base}/v0/provision`, undefined, body);
    // M1 fix: POST /v0/provision returns feed fields nested under `out.feed`
    // (`feed.id`, `feed.discovery_url`, `feed.ingest_token`).
    const rawId = extractFeedField(out, 'id') ?? extractFeedField(out, 'feed_id');
    const rawDiscovery = extractFeedField(out, 'discovery_url');
    if (!rawId || !rawDiscovery) {
      die('unexpected /v0/provision response: missing feed.id or feed.discovery_url');
    }
    provisioned = true;
    feedId = sanitizeFeedId(rawId);
    workspaceId = typeof out.workspace_id === 'string' ? out.workspace_id : undefined;
    discoveryUrl = rawDiscovery;
    ingestToken = extractFeedField(out, 'ingest_token') ?? '';
    claimUrl = typeof out.claim_url === 'string' ? out.claim_url : undefined;
    savedApiKey = typeof out.api_key === 'string' ? out.api_key : undefined;
    credsPath = saveLocalCredentials({
      feed_id: feedId,
      api: base,
      api_key: savedApiKey,
      workspace_id: workspaceId,
      publisher_site: site,
      claim_url: claimUrl,
      saved_at: new Date().toISOString(),
    });
  }

  const discoveryDoc = (await call('GET', discoveryUrl, undefined)) as Record<string, unknown>;
  const scaffold = scaffoldSiteFiles({
    cwd,
    stack,
    publicDirArg,
    apiBase: base,
    feedId,
    publisherName: publisher,
    title,
    site,
    description,
    discoveryDoc,
    ingestToken,
    force,
  });

  const rel = (p: string | null) => (p ? relative(cwd, p) || '.' : null);

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          provisioned,
          reused,
          feed_id: feedId,
          workspace_id: workspaceId ?? null,
          api: base,
          api_key_saved_to: credsPath,
          claim_url: claimUrl ?? null,
          discovery_url: discoveryUrl,
          ingest_token: ingestToken,
          stack: scaffold.stack,
          files: {
            well_known: rel(scaffold.wellKnownPath),
            well_known_written: scaffold.wellKnownWritten,
            well_known_merge_required: scaffold.wellKnownMergeRequired,
            llms_txt: rel(scaffold.llmsTxtPath),
            llms_txt_written: scaffold.llmsTxtWritten,
            llms_txt_merge_required: scaffold.llmsTxtMergeRequired,
            middleware: rel(scaffold.middlewarePath),
            middleware_written: scaffold.middlewareWritten,
            merge_required: scaffold.mergeRequired,
          },
          well_known_snippet: scaffold.wellKnownMergeRequired
            ? scaffold.wellKnownSnippet
            : undefined,
          llms_txt_snippet: scaffold.llmsTxtMergeRequired ? scaffold.llmsTxtSnippet : undefined,
          middleware_snippet: scaffold.middlewareSnippet,
          head_tags: scaffold.headTags,
          next_steps: [
            scaffold.wellKnownMergeRequired
              ? `Review/update ${rel(scaffold.wellKnownPath)} with well_known_snippet (or pass --force)`
              : null,
            scaffold.llmsTxtMergeRequired
              ? `Merge llms_txt_snippet into existing ${rel(scaffold.llmsTxtPath)} (or pass --force)`
              : null,
            scaffold.mergeRequired
              ? `Merge the telemetry middleware snippet into ${rel(scaffold.middlewarePath)}`
              : null,
            'Add head_tags into your site layout <head>',
            'Deploy your site',
            `npx @helloaigent-dev/cli@0.2.4 verify --feed ${feedId}`,
            `npx @helloaigent-dev/cli@0.2.4 inbox enable --feed ${feedId}`,
            claimUrl ? `Hand claim_url to the site owner: ${claimUrl}` : null,
          ].filter(Boolean),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }

  const actionLabel = reused
    ? 'reused existing local feed & refreshed scaffold:'
    : provisioned
      ? 'provisioned workspace & scaffolded feed:'
      : 'scaffolded feed:';
  process.stdout.write(`✅ ${actionLabel} ${feedId}\n`);
  if (reused) {
    process.stdout.write(
      `   (pass --force-new if you intentionally want to provision a brand-new workspace)\n`,
    );
  }
  process.stdout.write('\n');
  process.stdout.write(`  stack detected:  ${scaffold.stack}\n`);
  process.stdout.write(
    `  discovery file:  ${rel(scaffold.wellKnownPath)}${scaffold.wellKnownMergeRequired ? ' ALREADY EXISTS for another feed — untouched (pass --force to replace)' : ''}\n`,
  );
  process.stdout.write(
    `  llms.txt:        ${rel(scaffold.llmsTxtPath)}${scaffold.llmsTxtMergeRequired ? ' ALREADY EXISTS — untouched (merge snippet below or pass --force)' : ''}\n`,
  );
  if (scaffold.middlewareWritten) {
    process.stdout.write(`  middleware:      ${rel(scaffold.middlewarePath)} (created)\n`);
  } else if (scaffold.mergeRequired) {
    process.stdout.write(
      `  middleware:      ${rel(scaffold.middlewarePath)} ALREADY EXISTS — untouched (merge snippet below)\n`,
    );
  } else {
    process.stdout.write(`  middleware:      skipped for static stack (optional snippet below)\n`);
  }
  process.stdout.write(`  credentials:     ${credsPath} (0600 — outside git)\n\n`);

  process.stdout.write(`Add these tags to your shared layout <head>:\n${scaffold.headTags}\n\n`);

  if (scaffold.llmsTxtMergeRequired) {
    process.stdout.write(
      `Merge this section into ${rel(scaffold.llmsTxtPath)}:\n\n${scaffold.llmsTxtSnippet}\n`,
    );
  }

  if (scaffold.wellKnownMergeRequired) {
    process.stdout.write(
      `Discovery document for ${rel(scaffold.wellKnownPath)}:\n\n${scaffold.wellKnownSnippet}\n`,
    );
  }

  if (scaffold.mergeRequired || !scaffold.middlewareWritten) {
    process.stdout.write(
      `${scaffold.mergeRequired ? `Merge this edge telemetry snippet into ${rel(scaffold.middlewarePath)}` : 'Optional edge telemetry middleware snippet'}:\n\n${scaffold.middlewareSnippet}\n`,
    );
  }

  if (claimUrl) {
    process.stdout.write(
      `Claim URL (hand this link to the site owner — single-use, attaches workspace to their account):\n  ${claimUrl}\n\n`,
    );
  }

  process.stdout.write(`Next steps after deploying your site:\n`);
  process.stdout.write(`  1. helloaigent verify --feed ${feedId}\n`);
  process.stdout.write(`  2. helloaigent inbox enable --feed ${feedId}\n`);
}

async function checkLlmsTxt(
  siteUrl: string,
): Promise<{ ok: boolean; url: string; detail: string }> {
  const cleanSite = siteUrl.replace(/\/+$/, '');
  const llmsUrl = `${cleanSite}/llms.txt`;
  try {
    const res = await fetch(llmsUrl, {
      redirect: 'follow',
      headers: { accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1' },
    });
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const body = await res.text();
    if (!res.ok) {
      return { ok: false, url: llmsUrl, detail: `HTTP ${res.status}` };
    }
    const trimmed = body.replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
      return { ok: false, url: llmsUrl, detail: 'empty response body' };
    }
    const looksHtml =
      contentType.includes('text/html') ||
      /^<!doctype html/i.test(trimmed) ||
      /^<html[\s>]/i.test(trimmed) ||
      /<(head|body|script|meta|div)\b/i.test(trimmed.slice(0, 512));
    if (looksHtml) {
      return {
        ok: false,
        url: llmsUrl,
        detail: 'returned HTML instead of Markdown/text (SPA fallback or missing file)',
      };
    }
    const looksJson =
      contentType.includes('application/json') ||
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'));
    if (looksJson) {
      return {
        ok: false,
        url: llmsUrl,
        detail: 'returned JSON instead of Markdown/text',
      };
    }
    if (!/^#\s+\S/m.test(trimmed)) {
      return {
        ok: false,
        url: llmsUrl,
        detail: 'missing Markdown heading (`# ...`) — verify /llms.txt is serving real content',
      };
    }
    return {
      ok: true,
      url: llmsUrl,
      detail: `HTTP 200 (${trimmed.length} bytes)`,
    };
  } catch (err) {
    return {
      ok: false,
      url: llmsUrl,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function verify(flags: Flags): Promise<void> {
  const creds = loadLocalCredentials();
  const feedId = str(flags, 'feed') ?? creds.default_feed;
  if (!feedId) {
    die('provide --feed <id> (or run `helloaigent init` first so a default feed is saved)');
  }
  const base = apiBase(flags, feedId);
  const token = consoleCredential(flags, base, feedId);
  const siteOverride = str(flags, 'site');

  const body: Record<string, unknown> = {};
  if (siteOverride) body.site_url = siteOverride;

  const report = await call(
    'POST',
    `${base}/v0/feeds/${encodeURIComponent(feedId)}/verify-site`,
    token,
    body,
  );
  const targetSite = String(
    siteOverride ?? report.site_url ?? creds.feeds[feedId]?.publisher_site ?? '',
  );
  const llmsCheck = targetSite
    ? await checkLlmsTxt(targetSite)
    : { ok: false, url: '/llms.txt', detail: 'missing site_url' };

  const allOk = report.status === 'installed' && llmsCheck.ok;

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: allOk,
          feed: feedId,
          verify_site: report,
          llms_txt: llmsCheck,
        },
        null,
        2,
      ) + '\n',
    );
    if (!allOk) process.exitCode = 1;
    return;
  }

  const icon = allOk ? '✅' : '⚠️ ';
  process.stdout.write(`${icon} ${feedId}: ${allOk ? 'verified' : report.status}\n\n`);
  for (const [name, chk] of Object.entries<{ ok: boolean; detail?: string }>(report.checks ?? {})) {
    const mark = chk.ok ? '✓' : '✗';
    process.stdout.write(`  ${mark} ${name}${chk.detail ? ` — ${chk.detail}` : ''}\n`);
  }
  process.stdout.write(
    `  ${llmsCheck.ok ? '✓' : '✗'} llms_txt — ${llmsCheck.detail} (${llmsCheck.url})\n`,
  );
  process.stdout.write(
    `\n  site: ${report.site_url}\n  checked at: ${report.checked_at}${report.verified ? '\n  status: domain verified (unverified caps lifted; provisional 7-day expiry cleared)' : ''}\n`,
  );

  if (!allOk) process.exitCode = 1;
}

async function inbox(flags: Flags, sub: string | undefined): Promise<void> {
  const creds = loadLocalCredentials();
  const feedId = str(flags, 'feed') ?? creds.default_feed;
  if (!feedId) {
    die('provide --feed <id> (or run `helloaigent init` first so a default feed is saved)');
  }
  const base = apiBase(flags, feedId);
  const token = consoleCredential(flags, base, feedId);
  const url = `${base}/v0/feeds/${encodeURIComponent(feedId)}/inbox-config`;

  if (sub === 'status') {
    const out = await call('GET', url, token);
    if (flags.json) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return;
    }
    process.stdout.write(
      `inbox for ${feedId}: ${out.enabled ? 'enabled' : 'disabled'} (active: ${Boolean(out.active)})\n`,
    );
    if (out.mcp_url) process.stdout.write(`  mcp_url:           ${out.mcp_url}\n`);
    if (out.conversations_url)
      process.stdout.write(`  conversations_url: ${out.conversations_url}\n`);
    return;
  }

  if (sub !== 'enable' && sub !== 'disable') {
    die(`unknown inbox subcommand: ${sub ?? '(none)'} — expected enable, disable, or status`);
  }

  const body: Record<string, unknown> = { enabled: sub === 'enable' };
  const webhookUrl = str(flags, 'webhook-url');
  if (webhookUrl !== undefined) body.webhook_url = webhookUrl;
  const alertEmail = str(flags, 'alert-email');
  if (alertEmail !== undefined) body.alert_email = alertEmail;

  const out = await call('PATCH', url, token, body);
  if (flags.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }
  process.stdout.write(`✅ inbox ${sub === 'enable' ? 'enabled' : 'disabled'} for ${feedId}\n`);
  if (out.conversations_url) {
    process.stdout.write(`  conversations_url: ${out.conversations_url}\n`);
  }
  if (out.mcp_url) {
    process.stdout.write(`  mcp_url:           ${out.mcp_url}\n`);
  }
  if (out.webhook_secret) {
    process.stdout.write(`  webhook_secret (shown once — save now):\n    ${out.webhook_secret}\n`);
  }
}

async function billing(flags: Flags, sub: string | undefined): Promise<void> {
  if (sub !== 'upgrade' && sub !== 'portal') {
    die(`unknown billing subcommand: ${sub ?? '(none)'} — expected upgrade or portal`);
  }
  const base = apiBase(flags);
  if (sub === 'portal') {
    const consoleUrl = `${base}/console/#usage`;
    const payload = {
      console_url: consoleUrl,
      requires_sign_in: true,
      message:
        'Managing payment methods, viewing invoices, and canceling a subscription require signing in to the Hello Aigent console (API keys cannot open the Stripe Customer Portal).',
    };
    if (flags.json) {
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      return;
    }
    process.stdout.write(`Manage billing in the Hello Aigent console (requires sign-in):\n`);
    process.stdout.write(`  ${consoleUrl}\n`);
    return;
  }

  // Prefer permanent workspace hak_ key over admin token (billing endpoints reject admin tokens).
  const token = explicitApiKey(flags) ?? storedKeyForApi(base);
  if (!token) {
    die(
      'a workspace API key (hak_...) is required for billing upgrade — pass --api-key, set HELLOAIGENT_API_KEY, or run `helloaigent init` and claim your workspace',
    );
  }
  const out = await call('POST', `${base}/v0/billing/checkout`, token, {});
  if (flags.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }
  process.stdout.write(`Pro ($${out.price_monthly_usd ?? 49}/mo) Stripe Checkout link:\n`);
  process.stdout.write(`  ${out.checkout_url}\n`);
  if (out.expires_at) process.stdout.write(`  expires: ${out.expires_at}\n`);
  process.stdout.write(
    `\nOpen the link above to complete checkout. Your workspace upgrades to Pro automatically once Stripe confirms payment.\n`,
  );
}

async function feedCreate(flags: Flags): Promise<void> {
  const title = str(flags, 'title') ?? die('--title is required');
  const publisher = str(flags, 'publisher') ?? die('--publisher is required');
  const site = str(flags, 'site') ?? die('--site is required');
  const description = str(flags, 'description') ?? die('--description is required');
  const topicsRaw = str(flags, 'topics');
  const body: Record<string, unknown> = {
    publisher_name: publisher,
    publisher_site: site,
    title,
    description,
  };
  if (topicsRaw)
    body.topics = topicsRaw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  const id = str(flags, 'id');
  if (id) body.id = id;

  const base = apiBase(flags);
  const out = await call('POST', `${base}/v0/feeds`, consoleCredential(flags, base), body);
  process.stdout.write(`✅ feed created: ${out.feed_id}\n\n`);
  process.stdout.write(
    `  publisher token (shown once — save it now):\n    ${out.publisher_token}\n\n`,
  );
  process.stdout.write(`  signing public key: ${out.signing_public_key}\n`);
  process.stdout.write(`  discovery URL:      ${out.discovery_url}\n`);
  process.stdout.write(`  publish URL:        ${out.publish_url}\n\n`);
  process.stdout.write(`  To publish:\n    export HELLOAIGENT_TOKEN=${out.publisher_token}\n`);
  process.stdout.write(
    `    helloaigent publish --feed ${out.feed_id} --type announcement --title "Hello" --summary "First update" --body "# Hi"\n`,
  );
}

async function feedList(flags: Flags): Promise<void> {
  const base = apiBase(flags);
  const out = await call('GET', `${base}/v0/feeds`, consoleCredential(flags, base));
  const feeds: any[] = out.feeds ?? [];
  if (!feeds.length) {
    process.stdout.write('no feeds yet — create one with `helloaigent feed create`\n');
    return;
  }
  for (const f of feeds) {
    process.stdout.write(
      `${f.id}\n  ${f.title} · ${f.publisher_name}\n  topics: ${(f.topics ?? []).join(', ')} · latest_seq: ${f.latest_seq}\n  discovery: ${f.discovery_url}\n\n`,
    );
  }
}

async function feedDiscovery(flags: Flags, feedId: string | undefined): Promise<void> {
  if (!feedId) die('usage: helloaigent feed discovery <feed-id> [--out <file>]');
  const out = await call(
    'GET',
    `${apiBase(flags, feedId)}/v0/feeds/${encodeURIComponent(feedId)}/discovery.json`,
    undefined,
  );
  const json = JSON.stringify(out, null, 2);
  const file = str(flags, 'out');
  if (file) {
    writeFileSync(file, json + '\n');
    process.stdout.write(
      `wrote ${file} — host it at ${out.publisher?.site ?? '<your-site>'}/.well-known/hello-aigent.json\n`,
    );
  } else {
    process.stdout.write(json + '\n');
  }
}

async function publish(flags: Flags): Promise<void> {
  assertAllowedFlags(
    flags,
    [
      'feed',
      'type',
      'audience',
      'title',
      'summary',
      'body',
      'body-file',
      'data',
      'action',
      'api',
      'api-key',
      'admin-token',
      'token',
      'help',
    ],
    'publish',
  );
  const creds = loadLocalCredentials();
  const feed = str(flags, 'feed') ?? creds.default_feed ?? die('--feed is required');
  const type = str(flags, 'type') ?? die('--type is required (offer|announcement|restock|content)');
  if ('audience' in flags && typeof flags.audience !== 'string') {
    die('--audience requires a value: public or subscribers_only');
  }
  const audience = str(flags, 'audience');
  if (audience !== undefined && audience !== 'public' && audience !== 'subscribers_only') {
    die('--audience must be public or subscribers_only');
  }
  const title = str(flags, 'title') ?? die('--title is required');
  const summary = str(flags, 'summary') ?? die('--summary is required');
  const bodyFile = str(flags, 'body-file');
  const bodyMarkdown = bodyFile ? readFileSync(bodyFile, 'utf8') : str(flags, 'body');
  if (!bodyMarkdown) die('provide --body <markdown> or --body-file <path>');

  let data: Record<string, unknown> = {};
  const dataRaw = str(flags, 'data');
  if (dataRaw) {
    try {
      data = JSON.parse(dataRaw);
    } catch {
      die('--data must be valid JSON');
    }
  }
  // Repeatable --action, each a JSON object { name, endpoint, input_schema }.
  const rawActions = flags['action'];
  const actionStrings = Array.isArray(rawActions)
    ? rawActions
    : typeof rawActions === 'string'
      ? [rawActions]
      : [];
  const actions = actionStrings.map((s, i) => {
    try {
      return JSON.parse(s);
    } catch {
      die(`--action[${i}] must be valid JSON`);
    }
  });

  const base = apiBase(flags, feed);
  const out = await call('POST', `${base}/v0/publish`, publishToken(flags, base, feed), {
    feed,
    type,
    ...(audience ? { audience } : {}),
    title,
    summary,
    body_markdown: bodyMarkdown,
    data,
    actions,
  });
  process.stdout.write(`✅ published to ${feed}: ${out.id}\n  signature: ${out.signature}\n`);
}

async function health(flags: Flags, feedId: string | undefined): Promise<void> {
  if (!feedId) die('usage: helloaigent health <feed-id>');
  const url = `${apiBase(flags, feedId)}/v0/feeds/${encodeURIComponent(feedId)}/health`;
  const res = await fetch(url);
  const text = await res.text();
  let out: any;
  try {
    out = text ? JSON.parse(text) : {};
  } catch {
    die(`GET ${url} → ${res.status}, non-JSON response: ${text.slice(0, 200)}`);
  }
  if (res.status !== 200 && res.status !== 503) {
    die(`GET ${url} → ${res.status}: ${out?.error?.message ?? JSON.stringify(out)}`);
  }

  const icon = out.status === 'ok' ? '✅' : '⚠️ ';
  process.stdout.write(`${icon} ${out.feed}: ${out.status}\n\n`);
  for (const [name, chk] of Object.entries<{ ok: boolean; detail?: string }>(out.checks ?? {})) {
    const mark = chk.ok ? '✓' : '✗';
    process.stdout.write(`  ${mark} ${name}${chk.detail ? ` — ${chk.detail}` : ''}\n`);
  }
  process.stdout.write(`\n  discovery: ${out.discovery_url}\n  checked at: ${out.checked_at}\n`);
  if (out.status !== 'ok') process.exitCode = 1;
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [cmd, sub, arg, ...rest] = positional;

  if (!cmd || flags.help || cmd === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  if (cmd === 'init') {
    assertNoExtraArgs(positional.slice(1), 'init');
    return init(flags);
  }
  if (cmd === 'verify') {
    assertNoExtraArgs(positional.slice(1), 'verify');
    return verify(flags);
  }
  if (cmd === 'inbox') {
    assertNoExtraArgs(positional.slice(2), `inbox ${sub ?? ''}`.trim());
    return inbox(flags, sub);
  }
  if (cmd === 'billing') {
    assertNoExtraArgs(positional.slice(2), `billing ${sub ?? ''}`.trim());
    return billing(flags, sub);
  }
  if (cmd === 'feed') {
    if (sub === 'create') {
      assertNoExtraArgs(positional.slice(2), 'feed create');
      return feedCreate(flags);
    }
    if (sub === 'list') {
      assertNoExtraArgs(positional.slice(2), 'feed list');
      return feedList(flags);
    }
    if (sub === 'discovery') {
      assertNoExtraArgs(rest, 'feed discovery');
      return feedDiscovery(flags, arg);
    }
    die(`unknown feed subcommand: ${sub ?? '(none)'} — see \`helloaigent help\``);
  }
  if (cmd === 'publish') {
    assertNoExtraArgs(positional.slice(1), 'publish');
    return publish(flags);
  }
  if (cmd === 'health') {
    assertNoExtraArgs(positional.slice(2), 'health');
    return health(flags, sub);
  }

  die(`unknown command: ${cmd} — see \`helloaigent help\``);
}

main().catch((err) => die(formatCliError(err)));
