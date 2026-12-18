#!/usr/bin/env node
// Drives an installed Cadre build on a CI runner, the way a buyer gets it.
//
// It uses only interfaces the shipped app already has:
//   - the public download links on cadre.cam and the GitHub release digests;
//   - the Agent API: a loopback MCP endpoint whose port and token the app
//     writes to <userData>/agent-api.json (read-only tools only);
//   - Chromium's DevTools protocol, when the app is launched with
//     --remote-debugging-port, to screenshot windows and to call the same
//     `license:deactivate` IPC that the Settings "Deactivate" button calls.
//
// Output is safe for public logs: a license email is never printed, and the
// key is never read by this script (it travels only inside the deep link).
// Needs Node 22+ (global fetch and WebSocket). No npm dependencies.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(list) {
  const out = {};
  for (let i = 0; i < list.length; i += 1) {
    const key = list[i];
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`);
    const value = list[i + 1];
    if (value === undefined || value.startsWith('--')) {
      out[key.slice(2)] = 'true';
    } else {
      out[key.slice(2)] = value;
      i += 1;
    }
  }
  return out;
}

function need(args, name) {
  const value = args[name];
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

/** Never let a license email reach a public log. */
export function redactStatus(status) {
  if (!status || typeof status !== 'object') return status;
  const copy = { ...status };
  if ('email' in copy) copy.email = copy.email ? '<redacted>' : null;
  if (copy.license && typeof copy.license === 'object') copy.license = redactStatus(copy.license);
  return copy;
}

function emitOutputs(pairs) {
  // Lines of key=value, ready for >> "$GITHUB_OUTPUT".
  for (const [key, value] of Object.entries(pairs)) {
    process.stdout.write(`${key}=${String(value).replace(/[\r\n]/g, ' ')}\n`);
  }
}

// ---------------------------------------------------------------------------
// Downloads and release matching
// ---------------------------------------------------------------------------

/** Find the href of the <a> tag with the given id in an HTML page. */
export function findLinkHref(html, linkId) {
  const tags = html.match(/<a\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (!new RegExp(`\\bid=["']${linkId}["']`).test(tag)) continue;
    const href = tag.match(/\bhref=["']([^"']+)["']/i);
    if (href) return href[1];
  }
  return null;
}

async function resolveDownload(args) {
  const page = need(args, 'page');
  const linkId = need(args, 'link-id');
  const res = await fetch(page, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${page} answered HTTP ${res.status}`);
  const html = await res.text();
  const href = findLinkHref(html, linkId);
  if (!href) throw new Error(`No download link with id="${linkId}" on ${page}`);
  const url = new URL(href, page).toString();
  emitOutputs({ url, name: path.posix.basename(new URL(url).pathname) });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function githubJson(url) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`GitHub API ${url} answered HTTP ${res.status}`);
  return res.json();
}

async function listReleases(repo) {
  const releases = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await githubJson(
      `https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`,
    );
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases.filter((release) => !release.draft);
}

/**
 * Prove the downloaded file is a published release asset: its SHA-256 must
 * equal the digest GitHub recorded for an asset of a release whose tag starts
 * with the prefix. Also report whether that release is the newest one.
 */
async function matchRelease(args) {
  const file = need(args, 'file');
  const repo = need(args, 'repo');
  const prefix = need(args, 'tag-prefix');
  const sha256 = await sha256File(file);
  const bytes = (await fsp.stat(file)).size;
  const releases = (await listReleases(repo)).filter(
    (release) => release.tag_name.startsWith(prefix) && !release.prerelease,
  );
  if (releases.length === 0) throw new Error(`No ${prefix}* releases in ${repo}`);
  releases.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
  for (const release of releases) {
    const asset = release.assets.find((candidate) => candidate.digest === `sha256:${sha256}`);
    if (!asset) continue;
    if (asset.size !== bytes) {
      throw new Error(`Size mismatch: downloaded ${bytes} bytes, release asset has ${asset.size}`);
    }
    emitOutputs({
      sha256,
      bytes,
      tag: release.tag_name,
      version: release.tag_name.slice(prefix.length),
      asset: asset.name,
      latest_tag: releases[0].tag_name,
      is_latest: release.tag_name === releases[0].tag_name,
    });
    return;
  }
  throw new Error(
    `Downloaded file (sha256 ${sha256}, ${bytes} bytes) matches no published ${prefix}* release asset in ${repo}`,
  );
}

async function releaseAsset(args) {
  const repo = need(args, 'repo');
  const tag = need(args, 'tag');
  const pattern = new RegExp(need(args, 'name-pattern'));
  const release = await githubJson(
    `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
  );
  const asset = release.assets.find((candidate) => pattern.test(candidate.name));
  if (!asset) throw new Error(`Release ${tag} has no asset matching ${pattern}`);
  emitOutputs({ url: asset.browser_download_url, name: asset.name });
}

// ---------------------------------------------------------------------------
// Agent API (MCP over loopback HTTP, stateless, JSON responses)
// ---------------------------------------------------------------------------

function parseRpcBody(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  // Tolerate an SSE-framed answer as well.
  const data = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .join('');
  return JSON.parse(data);
}

function toolText(result) {
  return (result?.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

export async function callTool(info, name, toolArgs = {}) {
  const res = await fetch(`http://127.0.0.1:${info.port}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${info.token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: toolArgs },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Agent API ${name}: HTTP ${res.status}`);
  const message = parseRpcBody(text);
  if (message.error) throw new Error(`Agent API ${name}: ${message.error.message}`);
  const result = message.result;
  if (result?.structuredContent && !result.isError) return result.structuredContent;
  const body = toolText(result);
  if (result?.isError) throw new Error(`Agent API ${name} failed: ${body.slice(0, 300)}`);
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

async function readInfo(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

async function waitAgent(args) {
  const file = need(args, 'info');
  const timeoutMs = Number(args.timeout ?? 180) * 1000;
  const deadline = Date.now() + timeoutMs;
  let lastError = 'connection file not written yet';
  while (Date.now() < deadline) {
    try {
      const info = await readInfo(file);
      const state = await callTool(info, 'get_app_state');
      console.error(JSON.stringify(redactStatus(state), null, 2));
      if (args['expect-version'] && state.version !== args['expect-version']) {
        throw new Error(`App reports version ${state.version}, expected ${args['expect-version']}`);
      }
      emitOutputs({ version: state.version, license_active: Boolean(state.license?.active) });
      return;
    } catch (err) {
      if (String(err?.message).startsWith('App reports version')) throw err;
      lastError = String(err?.message ?? err);
    }
    await sleep(2000);
  }
  throw new Error(`Agent API not reachable after ${timeoutMs / 1000}s: ${lastError}`);
}

async function waitLicense(args) {
  const file = need(args, 'info');
  const expect = need(args, 'expect'); // active | free
  const timeoutMs = Number(args.timeout ?? 120) * 1000;
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const status = await callTool(await readInfo(file), 'get_license_status');
      last = status;
      const done =
        expect === 'active'
          ? status.active === true && status.plan === 'pro' && status.mode === 'live'
          : status.active === false;
      if (done) {
        console.error(JSON.stringify(redactStatus(status), null, 2));
        emitOutputs({
          active: status.active,
          plan: status.plan,
          mode: status.mode,
          perpetual: Boolean(status.perpetual),
          expires_at: status.expiresAt ? new Date(status.expiresAt).toISOString() : '',
        });
        return;
      }
    } catch (err) {
      lastError = String(err?.message ?? err);
    }
    await sleep(3000);
  }
  throw new Error(
    `License did not become ${expect} within ${timeoutMs / 1000}s. Last status: ${JSON.stringify(
      redactStatus(last),
    )}${lastError ? `; last error: ${lastError}` : ''}`,
  );
}

// ---------------------------------------------------------------------------
// DevTools protocol
// ---------------------------------------------------------------------------

async function cdpTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`DevTools list answered HTTP ${res.status}`);
  return (await res.json()).filter((target) => target.type === 'page' && target.webSocketDebuggerUrl);
}

async function withCdp(wsUrl, fn) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DevTools connection timed out')), 10_000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    });
  });
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    const waiter = message.id ? pending.get(message.id) : undefined;
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  const send = (method, params = {}, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`DevTools ${method} timed out`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  try {
    return await fn(send);
  } finally {
    ws.close();
  }
}

async function evaluate(send, expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
    throw new Error(String(detail).split('\n')[0]);
  }
  return result.result?.value;
}

// Runs in the renderer. Only the main window's role may read license status.
const PROBE_MAIN_WINDOW = `(async () => {
  const api = window.electron && window.electron.ipcRenderer;
  if (!api || typeof api.invoke !== 'function') return { bridge: false };
  try {
    const status = await api.invoke('license:get-status');
    return { bridge: true, ok: true, active: !!(status && status.active) };
  } catch (err) {
    return { bridge: true, ok: false };
  }
})()`;

const DEACTIVATE = `(async () => {
  const status = await window.electron.ipcRenderer.invoke('license:deactivate');
  return { active: !!(status && status.active), plan: status && status.plan };
})()`;

async function findMainWindow(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let seen = [];
  while (Date.now() < deadline) {
    try {
      const targets = await cdpTargets(port);
      seen = targets.map((target) => target.url.replace(/\?.*$/, ''));
      for (const target of targets) {
        const probe = await withCdp(target.webSocketDebuggerUrl, (send) =>
          evaluate(send, PROBE_MAIN_WINDOW),
        ).catch(() => null);
        if (probe?.ok) return target;
      }
    } catch {
      // DevTools not up yet.
    }
    await sleep(2000);
  }
  throw new Error(
    `No Cadre main window answered over DevTools within ${timeoutMs / 1000}s (pages: ${
      seen.join(', ') || 'none'
    })`,
  );
}

async function cdpMain(args) {
  const port = need(args, 'port');
  const target = await findMainWindow(port, Number(args.timeout ?? 120) * 1000);
  console.error(`Main window: ${target.title || '(untitled)'} ${target.url.replace(/\?.*$/, '')}`);
  emitOutputs({ main_window: 'found' });
}

async function cdpScreens(args) {
  const port = need(args, 'port');
  const dir = need(args, 'dir');
  const label = need(args, 'label');
  await fsp.mkdir(dir, { recursive: true });
  let targets = [];
  try {
    targets = await cdpTargets(port);
  } catch (err) {
    console.error(`No DevTools targets: ${err.message}`);
    return;
  }
  let index = 0;
  for (const target of targets) {
    index += 1;
    try {
      const shot = await withCdp(target.webSocketDebuggerUrl, async (send) => {
        const visible = await evaluate(send, 'document.visibilityState').catch(() => 'unknown');
        if (visible === 'hidden') return null;
        return send('Page.captureScreenshot', { format: 'png' }, 15_000);
      });
      if (!shot?.data) continue;
      const file = path.join(dir, `${label}-window-${index}.png`);
      await fsp.writeFile(file, Buffer.from(shot.data, 'base64'));
      console.error(`Saved ${file}`);
    } catch (err) {
      console.error(`Window ${index}: no screenshot (${err.message})`);
    }
  }
}

async function cdpDeactivate(args) {
  const port = need(args, 'port');
  const target = await findMainWindow(port, Number(args.timeout ?? 60) * 1000);
  const result = await withCdp(target.webSocketDebuggerUrl, (send) => evaluate(send, DEACTIVATE));
  console.error(`Deactivate answered: ${JSON.stringify(result)}`);
  if (result?.active) throw new Error('The app still reports an active license after deactivation');
  emitOutputs({ deactivated: true });
}

// ---------------------------------------------------------------------------
// Test license: from repository secrets, or through an encrypted handshake
// ---------------------------------------------------------------------------
//
// The handshake lets a person (or an agent acting for the owner) hand the
// test license to one running job without storing it in GitHub:
//   1. The job makes a single-use X25519 key pair and posts the public key as
//      a comment on the handshake issue (as github-actions[bot]).
//   2. The owner answers with the license sealed to that key
//      (handshake-respond.mjs): ephemeral X25519 + HKDF-SHA256 + AES-256-GCM,
//      bound to the run id, attempt and job name.
//   3. The job accepts a reply only from the owner, a member or a
//      collaborator, decrypts it in memory, masks every form of the values,
//      and deletes both comments. The private key never leaves the runner and
//      dies with it, so the public ciphertext is useless afterwards.

export const HANDSHAKE_INFO = 'cadre-install-test-handshake-v1';
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

function exportPublicKey(key) {
  return key.export({ format: 'der', type: 'spki' }).toString('base64');
}

function importPublicKey(b64) {
  return crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
}

function handshakeAesKey(shared, binding) {
  return Buffer.from(
    crypto.hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from(`${HANDSHAKE_INFO}|${binding}`), 32),
  );
}

export function handshakeBinding(runId, attempt, job) {
  return `run=${runId} attempt=${attempt} job=${job}`;
}

/** Seal a payload to a runner's public key (used by the responder). */
export function sealToRunner(runnerPublicKeyB64, payload, binding) {
  const runnerKey = importPublicKey(runnerPublicKeyB64);
  if (runnerKey.asymmetricKeyType !== 'x25519') throw new Error('Runner key is not X25519');
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: runnerKey });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', handshakeAesKey(shared, binding), iv);
  cipher.setAAD(Buffer.from(binding));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { epk: exportPublicKey(ephemeral.publicKey), iv: iv.toString('base64'), ct: ct.toString('base64') };
}

/** Open a sealed payload with the runner's private key. */
export function openOnRunner(privateKey, sealed, binding) {
  const shared = crypto.diffieHellman({ privateKey, publicKey: importPublicKey(sealed.epk) });
  const data = Buffer.from(sealed.ct, 'base64');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    handshakeAesKey(shared, binding),
    Buffer.from(sealed.iv, 'base64'),
  );
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

export function requestMarker(binding) {
  return `<!-- cadre-handshake-request ${binding} -->`;
}

export function replyMarker(binding, sealed) {
  return `<!-- cadre-handshake-reply ${binding} epk=${sealed.epk} iv=${sealed.iv} ct=${sealed.ct} -->`;
}

export function parseReply(body, binding) {
  const prefix = `<!-- cadre-handshake-reply ${binding} `;
  const start = body.indexOf(prefix);
  if (start < 0) return null;
  const rest = body.slice(start + prefix.length, body.indexOf('-->', start));
  const fields = Object.fromEntries(
    rest
      .trim()
      .split(/\s+/)
      .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
  );
  return fields.epk && fields.iv && fields.ct ? fields : null;
}

export function parseRequest(body) {
  const match = body.match(
    /<!-- cadre-handshake-request (run=\d+ attempt=\d+ job=[a-z]+) -->[\s\S]*?`([A-Za-z0-9+/=]+)`/,
  );
  return match ? { binding: match[1], publicKey: match[2] } : null;
}

async function githubRequest(method, apiPath, body) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
  };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${apiPath} answered HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

function validLicense(license) {
  return (
    license &&
    typeof license.key === 'string' &&
    /^[A-Za-z0-9-]{8,80}$/.test(license.key) &&
    typeof license.email === 'string' &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(license.email)
  );
}

export function activationLink(license) {
  const url = new URL('cadre://activate');
  url.searchParams.set('key', license.key);
  url.searchParams.set('email', license.email);
  return url.href;
}

/** Tell the runner to hide every form of the values before anything else runs. */
function maskLicense(license) {
  const forms = new Set([
    license.key,
    license.email,
    license.email.toLowerCase(),
    encodeURIComponent(license.email),
    encodeURIComponent(license.email.toLowerCase()),
    activationLink(license),
  ]);
  for (const form of forms) process.stdout.write(`::add-mask::${form}\n`);
}

async function receiveByHandshake(issue, job, timeoutMs) {
  const repo = process.env.GITHUB_REPOSITORY;
  const binding = handshakeBinding(process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT ?? '1', job);
  const pair = crypto.generateKeyPairSync('x25519');
  const request = await githubRequest('POST', `/repos/${repo}/issues/${issue}/comments`, {
    body: [
      requestMarker(binding),
      `Automated: the Cadre install test (${binding}) is waiting for its test license.`,
      `Single-use public key (X25519): \`${exportPublicKey(pair.publicKey)}\``,
      '',
      'Only this runner holds the private key. This comment is deleted when the license arrives.',
    ].join('\n'),
  });
  console.error(`Handshake: posted a public key on issue #${issue}; waiting up to ${timeoutMs / 60000} min.`);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      await sleep(5000);
      const comments = await githubRequest(
        'GET',
        `/repos/${repo}/issues/${issue}/comments?per_page=100&since=${encodeURIComponent(request.created_at)}`,
      );
      for (const comment of comments) {
        if (comment.id === request.id || !TRUSTED_ASSOCIATIONS.has(comment.author_association)) continue;
        const sealed = parseReply(comment.body ?? '', binding);
        if (!sealed) continue;
        const license = openOnRunner(pair.privateKey, sealed, binding);
        if (!validLicense(license)) throw new Error('Handshake reply decrypted to an invalid license');
        maskLicense(license);
        await githubRequest('DELETE', `/repos/${repo}/issues/comments/${comment.id}`).catch(() =>
          console.error('Handshake: could not delete the reply comment (harmless: it is useless without this runner).'),
        );
        console.error(`Handshake: license received from ${comment.user?.login} and decrypted on the runner.`);
        return license;
      }
    }
    throw new Error(`No handshake reply within ${timeoutMs / 60000} min`);
  } finally {
    await githubRequest('DELETE', `/repos/${repo}/issues/comments/${request.id}`).catch(() => {});
  }
}

function writeOutput(pairs) {
  const file = process.env.GITHUB_OUTPUT;
  const text = Object.entries(pairs)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
  if (file) fs.appendFileSync(file, text);
  else process.stderr.write(text);
}

async function prepareLicense(args) {
  const out = need(args, 'out');
  const job = need(args, 'job');
  if (process.env.WANT_ACTIVATION !== 'true') {
    writeOutput({ enabled: false, source: 'not requested' });
    return;
  }
  let license = null;
  let source = '';
  if (process.env.KEY && process.env.EMAIL) {
    license = { key: process.env.KEY.trim(), email: process.env.EMAIL.trim() };
    if (!validLicense(license)) throw new Error('The CADRE_TEST_LICENSE_* secrets do not look like a key and an email');
    maskLicense(license);
    source = 'repository secrets';
  } else if (process.env.HANDSHAKE_ISSUE) {
    license = await receiveByHandshake(
      process.env.HANDSHAKE_ISSUE,
      job,
      Number(args.timeout ?? 900) * 1000,
    );
    source = 'encrypted handshake';
  }
  if (!license) {
    process.stdout.write(
      '::notice::Activation skipped: add the CADRE_TEST_LICENSE_KEY and CADRE_TEST_LICENSE_EMAIL repository secrets, or run with a handshake issue.\n',
    );
    writeOutput({ enabled: false, source: 'none' });
    return;
  }
  await fsp.writeFile(out, JSON.stringify(license), { mode: 0o600 });
  writeOutput({ enabled: true, source });
}

/**
 * Ask the license server about the key with /licenses/validate, the
 * idempotent route: it never takes or frees a device slot. Prints only the
 * verdict, the error text and the dates, never the customer email.
 */
async function licenseCheck(args) {
  const license = JSON.parse(await fsp.readFile(need(args, 'file'), 'utf8'));
  if (!validLicense(license)) throw new Error('License file is invalid');
  const api = need(args, 'api').replace(/\/$/, '');
  const res = await fetch(`${api}/licenses/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ license_key: license.key, instance_id: '' }).toString(),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  const verdict = {
    http: res.status,
    valid: body.valid === true,
    error: typeof body.error === 'string' ? body.error : null,
    code: typeof body.code === 'string' ? body.code : null,
    status: body.license_key?.status ?? null,
    expires_at: body.license_key?.expires_at ?? null,
  };
  console.error(`License server (validate): ${JSON.stringify(verdict)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `License server answer for the test key (validate, no device slot used): \`${JSON.stringify(verdict)}\`\n\n`,
    );
  }
  writeOutput({ server_valid: verdict.valid, server_error: verdict.error ?? '' });
  if (args.expect === 'refused' && verdict.valid) {
    throw new Error('The license server still accepts this key, but it should refuse it');
  }
  if (args.expect === 'active' && !verdict.valid) {
    throw new Error(`The license server refuses this key: ${verdict.error ?? 'no reason given'}`);
  }
}

async function deepLink(args) {
  const license = JSON.parse(await fsp.readFile(need(args, 'file'), 'utf8'));
  if (!validLicense(license)) throw new Error('License file is invalid');
  process.stdout.write(activationLink(license));
}

// ---------------------------------------------------------------------------

const commands = {
  'prepare-license': prepareLicense,
  'deep-link': deepLink,
  'license-check': licenseCheck,
  'resolve-download': resolveDownload,
  'match-release': matchRelease,
  'release-asset': releaseAsset,
  'wait-agent': waitAgent,
  'wait-license': waitLicense,
  'cdp-main': cdpMain,
  'cdp-screens': cdpScreens,
  'cdp-deactivate': cdpDeactivate,
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  const run = commands[command];
  if (!run) {
    console.error(`Usage: cadre-probe.mjs <${Object.keys(commands).join('|')}> [--flags]`);
    process.exit(2);
  }
  run(parseArgs(rest)).catch((err) => {
    console.error(`::error::${String(err?.message ?? err)}`);
    process.exit(1);
  });
}
