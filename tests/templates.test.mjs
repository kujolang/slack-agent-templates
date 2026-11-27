import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import {join, relative} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {jsonResponse, retryAfter} from '../agents/backend-developer/src/connectors/provider.mjs';
import {verifySlackRequest} from '../agents/backend-developer/src/connectors/slack.mjs';
import {schema} from '../agents/backend-developer/src/store-schema.mjs';
import {fetchViaWorker} from '../agents/backend-developer/workers/slack-pilot/worker-fetch.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const agents = join(root, 'agents');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const catalogPath = 'workers/slack-pilot/catalog.generated.mjs';
const publicRepo = 'https://github.com/kujolang/slack-agent-templates';

function entries(directory) {
  return readdirSync(directory, {withFileTypes: true}).flatMap((entry) => {
    const file = join(directory, entry.name);
    assert.ok(entry.isFile() || entry.isDirectory(), 'template contents must be ordinary files and directories');
    return entry.isDirectory() ? entries(file) : [file];
  });
}

function runtimeFiles(directory) {
  return ['src', 'workers'].flatMap((area) => entries(join(directory, area)))
    .map((file) => relative(directory, file))
    .filter((file) => file.endsWith('.mjs') && file !== catalogPath).sort();
}

test('every catalog role contains the same runtime and a complete independent dependency lock', () => {
  const index = readJson(join(root, 'templates.json'));
  assert.equal(index.schema, 'kujo.slack.templates/v1');
  assert.ok(index.templates.length > 0);
  assert.equal(new Set(index.templates.map(({id}) => id)).size, index.templates.length);
  assert.deepEqual(index.templates.map(({slug}) => slug).sort(),
    readdirSync(agents, {withFileTypes: true}).filter((entry) => entry.isDirectory()).map(({name}) => name).sort());

  const base = join(agents, 'backend-developer');
  const runtime = runtimeFiles(base);
  const shared = runtime.map((file) => readFileSync(join(base, file)));
  const baseLock = readJson(join(base, 'package-lock.json'));
  const {['']: _basePackage, ...expectedDependencies} = baseLock.packages;
  assert.ok(expectedDependencies['node_modules/@cloudflare/workerd-linux-64']);

  for (const {id, name, slug, source, deploy} of index.templates) {
    assert.match(slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.equal(source, `${publicRepo}/tree/main/agents/${slug}`);
    assert.equal(deploy, 'https://deploy.workers.cloudflare.com/?' + new URLSearchParams({url: source}));
    const folder = join(agents, slug);
    assert.deepEqual(runtimeFiles(folder), runtime, slug);
    runtime.forEach((file, offset) => assert.ok(readFileSync(join(folder, file)).equals(shared[offset]), `${slug}: ${file}`));

    const rawCatalog = readFileSync(join(folder, catalogPath), 'utf8').trim();
    assert.match(rawCatalog, /^export default /);
    assert.ok(rawCatalog.endsWith(';'));
    const catalog = JSON.parse(rawCatalog.slice('export default '.length, -1));
    assert.equal(catalog.slug, slug);
    assert.equal(catalog.role.id, id);
    assert.equal(catalog.role.name, name);
    const portrait = Buffer.from(catalog.portrait, 'base64');
    assert.equal(portrait.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(portrait.readUInt32BE(16), 640);
    assert.equal(portrait.readUInt32BE(20), 640);

    const pkg = readJson(join(folder, 'package.json'));
    const lock = readJson(join(folder, 'package-lock.json'));
    const {['']: lockedPackage, ...dependencies} = lock.packages;
    assert.equal(lock.name, pkg.name);
    assert.equal(lockedPackage.name, pkg.name);
    assert.deepEqual(lockedPackage.devDependencies, pkg.devDependencies);
    assert.deepEqual(dependencies, expectedDependencies, slug);
    const wrangler = readFileSync(join(folder, 'wrangler.toml'), 'utf8');
    assert.ok(wrangler.includes(`name = "${pkg.name}"`));
    assert.match(wrangler, /^main = "workers\/slack-pilot\/customer\.mjs"$/m);
  }
});

test('the exact signed Slack payload preserves Unicode and provider retry times stay finite', async () => {
  const secret = 'synthetic_slack_signing_key';
  const timestamp = '1795700000';
  const raw = Buffer.from(JSON.stringify({type: 'url_verification', challenge: 'Café'}));
  const signature = createHmac('sha256', secret).update(`v0:${timestamp}:`).update(raw).digest('hex');
  assert.equal(verifySlackRequest(raw, {'x-slack-request-timestamp': timestamp, 'x-slack-signature': 'v0=' + signature},
    secret, Number(timestamp) * 1000).challenge, 'Café');
  assert.deepEqual(await jsonResponse(new Response('{"text":"Café"}')), {text: 'Café'});
  assert.equal(retryAfter(new Response(null, {headers: {'Retry-After': '30'}})).retryMs, 30000);
  assert.deepEqual(retryAfter(new Response(null, {headers: {'Retry-After': 'Infinity'}})), {state: 'dead'});
});

test('rejected upstream redirects cancel their response streams', async () => {
  let cancelled = false;
  const body = new ReadableStream({cancel() { cancelled = true; }});
  const response = new Response(body, {status: 302});
  await assert.rejects(fetchViaWorker('https://example.invalid', {redirect: 'error'}, (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return response;
  }), /redirected/);
  assert.equal(cancelled, true);
});

test('the rolling model quota uses an indexed time window with identical counts', () => {
  const store = new DatabaseSync(':memory:');
  try {
    store.exec(schema);
    const insert = store.prepare('INSERT INTO entity VALUES (?,?,?,?)');
    for (const [id, app, team, created, counted] of [
      ['old', 'A1', 'T1', 20, 9], ['active', 'A1', 'T1', 40, 2], ['other', 'A2', 'T1', 50, 4],
    ]) insert.run('slack-preview-attempt', 'workspace', id, JSON.stringify({app, team, created, counted}));
    const query = `SELECT coalesce(sum(json_extract(value,'$.counted')),0) AS n FROM entity
      WHERE kind='slack-preview-attempt' AND json_extract(value,'$.app')=? AND json_extract(value,'$.team')=?
        AND CAST(json_extract(value,'$.created') AS INTEGER)>?`;
    assert.equal(store.prepare(query).get('A1', 'T1', 30).n, 2);
    assert.match(store.prepare('EXPLAIN QUERY PLAN ' + query).get('A1', 'T1', 30).detail, /slack_preview_usage_window/);
  } finally { store.close(); }
});
