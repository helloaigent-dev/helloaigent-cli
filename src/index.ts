#!/usr/bin/env node
// Hello Aigent publisher CLI. A thin, dependency-free wrapper over the /v0
// publisher API (POST /v0/feeds, GET /v0/feeds, GET .../discovery.json,
// POST /v0/publish) — the same calls the thin UI makes. Built so a publisher,
// or their agent, can run the whole loop from a terminal with no UI.
//
// Config (flags win over env):
//   --api      / HELLOAIGENT_API            API base (default https://api.helloaigent.dev)
//   --api-key  / HELLOAIGENT_API_KEY        workspace API key (hak_...) — required to create/list
//                                            feeds, unless using the admin token; preferred over it
//                                            when both are set
//   --admin-token / HELLOAIGENT_ADMIN_TOKEN admin token — alternative to --api-key (ops/dogfood only)
//   --token    / HELLOAIGENT_TOKEN          publish token (a feed's own publisher token); falls back
//                                            to --api-key / HELLOAIGENT_API_KEY if unset

import { readFileSync } from 'node:fs';
import { writeFileSync } from 'node:fs';

const DEFAULT_API = 'https://api.helloaigent.dev';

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
      const key = a.slice(2);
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

function apiBase(flags: Flags): string {
  return (str(flags, 'api') ?? process.env.HELLOAIGENT_API ?? DEFAULT_API).replace(/\/$/, '');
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
    die(`${method} ${url} → ${res.status}, non-JSON response: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg = parsed?.error?.message ?? JSON.stringify(parsed);
    die(`${method} ${url} → ${res.status}: ${msg}`);
  }
  return parsed;
}

const USAGE = `Hello Aigent publisher CLI

Usage:
  helloaigent feed create   --title <t> --publisher <name> --site <url> --description <d>
                            [--topics a,b,c] [--id <slug>]   (needs a workspace API key or admin token)
  helloaigent feed list                                       (needs a workspace API key or admin token)
  helloaigent feed discovery <feed-id> [--out <file>]         (public)
  helloaigent publish       --feed <id> --type <offer|announcement|restock|content>
                            --title <t> --summary <s> (--body <md> | --body-file <path>)
                            [--data <json>] [--action <json> ...]   (needs publish token,
                            or a workspace API key for a feed you own)
  helloaigent health <feed-id>                                (public) discovery reachable,
                            key present, schema sanity — exits 1 if degraded

Auth (flags override env):
  --api <url>            API base            (env HELLOAIGENT_API, default ${DEFAULT_API})
  --api-key <key>        workspace API key   (env HELLOAIGENT_API_KEY, a hak_... key — see
                          "helloaigent-publisher" / the console's API keys screen; preferred
                          over --admin-token when both are set)
  --admin-token <tok>    admin token, ops/dogfood only (env HELLOAIGENT_ADMIN_TOKEN)
  --token <tok>          publish             (env HELLOAIGENT_TOKEN; falls back to --api-key)

Examples:
  helloaigent feed create --title "Acme Roast Drops" --publisher "Acme Coffee" \\
    --site https://acme.example --description "Restocks & offers" --topics restocks,offers
  helloaigent publish --feed acme-roast-drops --type restock \\
    --title "Yirgacheffe back in stock" --summary "Agent-exclusive early access" \\
    --body "# Back in stock" --data '{"sku":"ETH-YIRG"}'
`;

function apiKey(flags: Flags): string | undefined {
  return str(flags, 'api-key') ?? process.env.HELLOAIGENT_API_KEY;
}

/**
 * Feed create/list are "operate this workspace" calls — a workspace API key
 * authorizes exactly what that workspace's owner can do, which includes
 * creating and listing its own feeds. Prefer the workspace key over the
 * global admin token when both are set, since the key is what a self-serve
 * user can actually be handed — the admin token is a global ops credential
 * no self-serve user is ever given.
 */
function consoleCredential(flags: Flags): string {
  const key = apiKey(flags);
  if (key) return key;
  const admin = str(flags, 'admin-token') ?? process.env.HELLOAIGENT_ADMIN_TOKEN;
  if (admin) return admin;
  die(
    'a credential is required — pass --api-key or --admin-token (or set HELLOAIGENT_API_KEY / HELLOAIGENT_ADMIN_TOKEN)',
  );
}

function publishToken(flags: Flags): string {
  const t = str(flags, 'token') ?? process.env.HELLOAIGENT_TOKEN ?? apiKey(flags);
  if (!t)
    die(
      'publish token required — pass --token/--api-key or set HELLOAIGENT_TOKEN/HELLOAIGENT_API_KEY',
    );
  return t;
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

  const out = await call('POST', `${apiBase(flags)}/v0/feeds`, consoleCredential(flags), body);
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
  const out = await call('GET', `${apiBase(flags)}/v0/feeds`, consoleCredential(flags));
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
  const out = await call('GET', `${apiBase(flags)}/v0/feeds/${feedId}/discovery.json`, undefined);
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
  const feed = str(flags, 'feed') ?? die('--feed is required');
  const type = str(flags, 'type') ?? die('--type is required (offer|announcement|restock|content)');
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

  const out = await call('POST', `${apiBase(flags)}/v0/publish`, publishToken(flags), {
    feed,
    type,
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
  const url = `${apiBase(flags)}/v0/feeds/${feedId}/health`;
  const res = await fetch(url);
  const text = await res.text();
  let out: any;
  try {
    out = text ? JSON.parse(text) : {};
  } catch {
    die(`GET ${url} → ${res.status}, non-JSON response: ${text.slice(0, 200)}`);
  }
  // 200 (ok) and 503 (degraded) both carry a real report; anything else is a
  // hard failure (404 unknown feed, etc.) — see schemas/error.schema.json.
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
  const [cmd, sub, arg] = positional;

  if (!cmd || flags.help || cmd === 'help') {
    process.stdout.write(USAGE);
    return;
  }

  if (cmd === 'feed') {
    if (sub === 'create') return feedCreate(flags);
    if (sub === 'list') return feedList(flags);
    if (sub === 'discovery') return feedDiscovery(flags, arg);
    die(`unknown feed subcommand: ${sub ?? '(none)'} — see \`helloaigent help\``);
  }
  if (cmd === 'publish') return publish(flags);
  if (cmd === 'health') return health(flags, sub);

  die(`unknown command: ${cmd} — see \`helloaigent help\``);
}

main().catch((err) => die(err instanceof Error ? err.message : String(err)));
