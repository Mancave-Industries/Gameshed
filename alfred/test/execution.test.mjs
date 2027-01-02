import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHarness, liveFixtures } from './harness.mjs';
import { executionSpec, safePath } from '../public/execution-policy.js';
import { generate, run, verifyInContainer, runNoCostSourceCheck } from '../runner/run.mjs';

const EVENT = '<!-- alfred-workflow-event:v1 -->\n';
const PROPOSAL = '<!-- alfred-workflow:v1 -->\n';
const SPEC = { repo: 'Gameshed', sha: 'b'.repeat(40), paths: ['value.js'], profile: 'node-tests', maxMicrousd: 200000 };
const NEXT = { title: 'Choose the next check', summary: 'The small draft fix passed its checks. Choose what to review next.',
  options: [{ id: 'review', label: 'Review the draft', detail: 'Recommended. Inspect the draft before any release.' }, { id: 'extend', label: 'Extend the test', detail: 'Prepare a broader test before considering release.' }] };
async function setup(t, { spec = SPEC, enabled = true } = {}) {
  const repos = liveFixtures();
  repos.Gameshed.sources = { 'value.js': 'export const value = 1;\n', 'alfred/README.md': 'Synthetic Alfred source.\n' };
  const issue = repos.Gameshed.issues[2];
  const proposal = JSON.parse(issue.body.slice(PROPOSAL.length));
  proposal.project = 'Alfred';
  proposal.title = 'Fix the synthetic test value';
  proposal.options[0].execution = spec;
  issue.body = PROPOSAL + JSON.stringify(proposal);
  const h = await createHarness({ repos, execution: enabled });
  t.after(h.restore);
  const session = await h.signIn();
  const option = proposal.options[0];
  const approve = () => h.request('/api/workflows/4/choice', { method: 'POST', session,
    body: { option: option.id, label: option.label, detail: option.detail, execution: option.execution, confirmCostMicrousd: spec.maxMicrousd } });
  const api = async (path, body, claims = {}) => {
    const r = await h.request('/api/executor' + path, { method: 'POST', body, headers: { Authorization: 'Bearer ' + await h.runnerToken(claims) } });
    if (r.status !== 200) throw Object.assign(new Error(r.json?.error), { status: r.status });
    return r.json;
  };
  return { h, session, approve, option, api };
}
function provider(output, calls) {
  return async (url, init) => {
    calls.push(url);
    if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 1000 });
    assert.equal(JSON.parse(init.body).model, 'claude-haiku-4-5-20251001');
    return Response.json({ stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'submit_result', input: output }], usage: { input_tokens: 1000, output_tokens: 500 } });
  };
}

test('complete real HTTP path: approve → runner claim → Claude adapter → checks → GitHub read-back → verified → next decision', async t => {
  const { h, session, approve, api } = await setup(t);
  const accepted = await approve();
  assert.equal(accepted.status, 200);
  const id = accepted.json.workflow.decisionId;
  const calls = [], checks = [];
  const output = { result: 'Corrected the synthetic value in a draft. The owner still needs to review it.', files: [{ path: 'value.js', content: 'export const value = 2;\n' }], nextDecision: NEXT };
  const result = await run({ decisionId: id, api, apiKey: 'fake', provider: provider(output, calls), checkout: '/synthetic',
    verify: async (root, spec, files, result) => { assert.equal(spec.sha, SPEC.sha); checks.push(result.files[0].content); } });
  assert.equal(result.status, 'verified');
  assert.equal(calls.length, 2, 'one count and exactly one inference');
  assert.equal(checks.length, 2, 'baseline before spend, then independent output check');
  const state = (await h.request('/api/workspace', { session })).json.workflows;
  const completed = state.find(w => w.number === 4);
  assert.equal(completed.status, 'verified');
  assert.match(completed.result, /isolated review branch/);
  assert.match(completed.result, /loaded the existing approved source files/);
  assert.match(completed.result, /Changed files: value.js/);
  assert.match(completed.result, /not independently fact-checked/);
  assert.deepEqual(completed.events.map(e => e.type), ['choice', 'started', 'checking', 'completed', 'verifying', 'verified']);
  const next = state.find(w => w.number > 4);
  assert.equal(next.title, NEXT.title);
  assert.equal(next.status, 'decision');
  assert.ok(next.options.every(o => !o.execution), 'no model-issued spending authority');
  await assert.rejects(api('/claim', { decisionId: id }), /already been consumed/);
  await api('/finish', { decisionId: id, phase: 'result', output, evidence: result.evidence });
  assert.equal(h.repos.Gameshed.issues.filter(i => i.title === '[Alfred workflow] ' + NEXT.title).length, 1);
  assert.equal(h.comments(4).filter(c => c.body.includes('"type":"completed"')).length, 1);
  assert.deepEqual(h.blocked, []);
});

test('checked file change publishes one next decision even when the model omits its suggestion', async t => {
  const { h, session, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  const output = { result: 'Prepared the approved change.', files: [{ path: 'value.js', content: 'export const value = 2;\n' }] };
  const calls = [];
  const result = await run({ decisionId: id, api, apiKey: 'fake', provider: provider(output, calls), checkout: '/synthetic', verify: async () => {} });
  assert.equal(result.status, 'verified');
  const next = (await h.request('/api/workspace', { session })).json.workflows.find(w => w.title === 'Review checked change ' + id);
  assert.equal(next.status, 'decision');
  assert.ok(next.options.every(o => !o.execution));
  await api('/finish', { decisionId: id, phase: 'result', output, evidence: result.evidence });
  assert.equal(h.repos.Gameshed.issues.filter(i => i.title === '[Alfred workflow] Review checked change ' + id).length, 1);
  assert.equal(calls.length, 2);
});

test('source download uses Worker-supported redirects and never forwards credentials or follows a second redirect', async t => {
  const { h, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  await api('/claim', { decisionId: id });
  const token = await h.runnerToken();
  const realFetch = globalThis.fetch;
  const archiveUrl = 'https://api.github.com/repos/Mancave-Industries/Gameshed/tarball/' + SPEC.sha;
  const downloadUrl = 'https://codeload.github.com/Mancave-Industries/Gameshed/legacy.tar.gz/' + SPEC.sha;
  let downloadStatus = 200;
  const downloads = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target === archiveUrl) {
      assert.equal(init.redirect, 'manual');
      assert.ok(init.headers.Authorization.startsWith('Bearer '));
      return new Response(null, { status: 302, headers: { location: downloadUrl } });
    }
    if (target === downloadUrl) {
      assert.equal(init.redirect, 'manual', 'Workers rejects redirect:error');
      assert.equal(init.headers, undefined, 'GitHub credential never reaches codeload');
      downloads.push(target);
      return new Response('synthetic archive', { status: downloadStatus,
        headers: downloadStatus === 302 ? { location: 'https://untrusted.test/archive' } : {} });
    }
    return realFetch(url, init);
  };
  try {
    const request = () => h.request('/api/executor/source', { method: 'POST', body: { decisionId: id },
      headers: { Authorization: 'Bearer ' + token } });
    const ok = await request();
    assert.equal(ok.status, 200);
    assert.equal(ok.text, 'synthetic archive');
    downloadStatus = 302;
    const rejected = await request();
    assert.equal(rejected.status, 403);
    assert.equal(rejected.json.code, 'source-download-unavailable');
    assert.equal(downloads.length, 2);
    assert.deepEqual(h.blocked, [], 'no second redirect destination was fetched');
    assert.deepEqual(h.anthropicCalls, []);
  } finally { globalThis.fetch = realFetch; }
});

test('simultaneous approvals and competing runner claims spend only once', async t => {
  const { approve, api } = await setup(t);
  const results = await Promise.all([approve(), approve()]);
  const id = results[0].json.workflow.decisionId;
  const claims = await Promise.allSettled([api('/claim', { decisionId: id }), api('/claim', { decisionId: id })]);
  assert.equal(claims.filter(x => x.status === 'fulfilled').length, 1);
});

test('startup probe diagnoses an expired blocked grant without consuming or reviving it', async t => {
  const { h, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  h.db.prepare('UPDATE executions SET status = ?, expires_at = ? WHERE decision_id = ?').run('blocked', 1, id);
  h.repos.Gameshed.runEvent = 'workflow_dispatch';
  const before = h.db.prepare('SELECT * FROM executions').all();
  const comments = JSON.stringify(h.comments(4));
  const logStart = h.githubLog.length;
  const result = await api('/probe', { decisionId: id }, { event_name: 'workflow_dispatch' });
  assert.deepEqual(result, { status: 'diagnosed', queueStatus: 'blocked', expired: true, alreadyClaimed: false, sourceFiles: 1, inferenceStarted: false });
  assert.deepEqual(h.db.prepare('SELECT * FROM executions').all(), before);
  assert.equal(JSON.stringify(h.comments(4)), comments);
  assert.ok(h.githubLog.slice(logStart).every(line => line.startsWith('GET ')));
  assert.deepEqual(h.anthropicCalls, []);
  assert.deepEqual(h.blocked, []);
  await assert.rejects(api('/claim', { decisionId: id }), /consumed/);
});

test('startup probe rejects unsigned and automatic requests and localises missing Actions access', async t => {
  const { h, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  const unsigned = await h.request('/api/executor/probe', { method: 'POST', body: { decisionId: id } });
  assert.equal(unsigned.status, 403);
  await assert.rejects(api('/probe', { decisionId: id }), e => e.status === 403);
  h.repos.Gameshed.runEvent = 'workflow_dispatch';
  h.repos.Gameshed.runStatus = 403;
  const rejected = await h.request('/api/executor/probe', { method: 'POST', body: { decisionId: id },
    headers: { Authorization: 'Bearer ' + await h.runnerToken({ event_name: 'workflow_dispatch' }) } });
  assert.deepEqual(rejected.json, { code: 'probe-actions-read-http-403' });
  assert.equal(h.db.prepare('SELECT status FROM executions').get().status, 'queued');
  assert.equal(h.comments(4).length, 1);
});

test('actual manual runner entry point stops after read-only probe without a model key', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alfred-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const event = join(root, 'event.json');
  await writeFile(event, JSON.stringify({ inputs: { mode: 'startup-probe', decision_id: '123' } }));
  const bootstrap = `globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://identity.test/')) return Response.json({value:'fake-oidc'});
    if (url === 'https://alfred.test/api/executor/probe' && init.method === 'POST' && JSON.parse(init.body).decisionId === 123)
      return Response.json({status:'diagnosed',queueStatus:'blocked',expired:true,alreadyClaimed:false,sourceFiles:1,inferenceStarted:false});
    throw new Error('Unexpected outbound request');
  };`;
  const stdout = execFileSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(bootstrap),
    new URL('../runner/run.mjs', import.meta.url).pathname], { encoding: 'utf8', env: { ...process.env,
    ALFRED_ORIGIN: 'https://alfred.test', GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: 'workflow_dispatch',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://identity.test/token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake', ANTHROPIC_API_KEY: '' } });
  assert.match(stdout, /Startup probe:.*"inferenceStarted":false/);
  assert.ok(!stdout.includes('fake-oidc'));
});

test('no activation, missing cost consent, changed scope and unsigned callbacks cannot start Claude', async t => {
  const { h, session, approve, option } = await setup(t, { enabled: false });
  assert.equal((await approve()).status, 409);
  assert.equal(h.comments(4).length, 0);
  h.env.ALFRED_EXECUTOR_SHA = 'a'.repeat(40); h.env.ALFRED_EXECUTOR_REF = 'refs/heads/main';
  const noConsent = await h.request('/api/workflows/4/choice', { method: 'POST', session, body: { option: option.id, label: option.label, detail: option.detail } });
  assert.equal(noConsent.status, 409);
  const unsigned = await h.request('/api/executor/claim', { method: 'POST', body: { decisionId: 1 } });
  assert.equal(unsigned.status, 403);
});

test('runner OIDC rejects wrong audience, repository, revision, expiry and paid reruns', async t => {
  const { approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  for (const claims of [{ aud: 'https://other.test' }, { repository_id: '1' }, { sha: 'c'.repeat(40) },
    { exp: 1 }, { run_attempt: '2' }, { workflow_ref: 'Mancave-Industries/Gameshed/.github/workflows/evil.yml@refs/heads/main' }]) {
    await assert.rejects(api('/claim', { decisionId: id }, claims), e => e.status === 403);
  }
});

test('scope mutation after approval and an earlier external start prevent a runner claim', async t => {
  const { h, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  const issue = h.repos.Gameshed.issues[2], original = issue.body;
  issue.body += ' ';
  await assert.rejects(api('/claim', { decisionId: id }), /scope changed/);
  issue.body = original;
  h.comments(4).push({ id: id + 1, body: EVENT + JSON.stringify({ type: 'started', decisionId: id }) });
  await assert.rejects(api('/claim', { decisionId: id }), /already started/);
});

test('failed checks report a blocker and never publish or create a next decision', async t => {
  const { h, session, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  const calls = [];
  const output = { result: 'A draft', files: [{ path: 'value.js', content: 'broken' }], nextDecision: NEXT };
  let checks = 0;
  await assert.rejects(run({ decisionId: id, api, apiKey: 'fake', provider: provider(output, calls),
    verify: async () => { if (++checks === 2) throw new Error('regression'); } }), /regression/);
  const state = (await h.request('/api/workspace', { session })).json.workflows.find(w => w.number === 4);
  assert.equal(state.status, 'blocked');
  assert.ok(!h.githubLog.some(l => l.startsWith('POST') && l.includes('/git/')));
  assert.equal(h.repos.Gameshed.issues.length, 3);
  await assert.rejects(api('/claim', { decisionId: id }), /already been consumed/);
});

test('runner loss is surfaced, not silently retried or called complete', async t => {
  const { h, session, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  await api('/claim', { decisionId: id });
  h.db.prepare('UPDATE executions SET heartbeat_at = ?').run(Date.now() - 21 * 60000);
  const state = (await h.request('/api/workspace', { session })).json.workflows.find(w => w.number === 4);
  assert.equal(state.status, 'blocked');
  assert.match(state.result, /charge/);
});

test('budget preflight, truncation and malformed output stop without inference retry', async () => {
  const task = { spec: { ...SPEC, maxMicrousd: 1 } };
  const calls = [];
  await assert.rejects(generate(task, [], 'fake', provider({}, calls)), /ceiling/);
  assert.equal(calls.length, 1);
  let inference = 0;
  await assert.rejects(generate({ spec: SPEC }, [], 'fake', async url => {
    if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 1000 });
    inference++; throw new Error('unknown transport result');
  }), /transport/);
  assert.equal(inference, 1);
});

test('Claude returns a typed result without parsing its surrounding prose or executing a tool', async () => {
  const output = { result: 'Reviewed source only.', files: [], nextDecision: NEXT };
  const requests = [];
  const provider = async (url, init) => {
    const body = JSON.parse(init.body); requests.push(body);
    assert.equal(body.tools[0].name, 'submit_result');
    assert.equal(body.tool_choice.name, 'submit_result');
    if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 1000 });
    return Response.json({ stop_reason: 'tool_use', content: [
      { type: 'text', text: 'Here is the review (not JSON).' },
      { type: 'tool_use', name: 'submit_result', input: output },
    ] });
  };
  assert.deepEqual(await generate({ spec: { ...SPEC, profile: 'source-review' }, project: 'Alfred' }, [], 'fake', provider), output);
  assert.equal(requests.length, 2, 'one count plus one inference, never a tool execution turn');
  assert.deepEqual(requests[0].tools, requests[1].tools, 'count includes the return schema');
  output.files.push({ path: 'value.js', content: 'unapproved edit' });
  await assert.rejects(generate({ spec: { ...SPEC, profile: 'source-review' } }, [], 'fake', provider), /scope/);
});

test('paths, repository and verification profile cannot escape the approved sandbox', () => {
  for (const p of ['../escape', '/etc/passwd', 'a/../x', '.github/workflows/x.yml', 'secrets.env', 'package.json', 'a//b']) assert.equal(safePath(p), false, p);
  assert.equal(executionSpec({ ...SPEC, repo: 'other' }), null);
  assert.equal(executionSpec({ ...SPEC, profile: 'bash -c anything' }), null);
});

test('container verifier runs original and changed code, with network and credentials isolated', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alfred-fixture-')); t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'value.js'), 'export const value = 1;\n');
  const commands = [];
  await verifyInContainer(root, SPEC, [{ path: 'value.js', content: 'export const value = 1;\n' }],
    { result: 'Draft', files: [{ path: 'value.js', content: 'export const value = 2;\n' }] }, async (bin, args, opts) => {
      assert.equal(bin, 'docker'); assert.ok(args.includes('--network=none')); assert.ok(args.includes('--read-only'));
      assert.ok(!args.includes('-e')); assert.ok(opts.timeout > 0); commands.push(args);
      return { stdout: '# tests 1\n# pass 1\n# fail 0\n' };
    });
  assert.equal(commands.length, 2);
});

let docker = false;
try { execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 5000 }); docker = true; } catch {}
test('real sandbox accepts a correct change and rejects an actual regression', { skip: !docker && !process.env.ALFRED_REQUIRE_DOCKER }, async t => {
  assert.ok(docker, 'Docker is mandatory in GitHub CI');
  execFileSync('docker', ['pull', 'node:24-bookworm-slim'], { stdio: 'ignore', timeout: 120000 });
  const root = await mkdtemp(join(tmpdir(), 'alfred-real-sandbox-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'test'));
  await writeFile(join(root, 'value.js'), 'export const value = 1;\n');
  await writeFile(join(root, 'test/value.test.mjs'), "import {value} from '../value.js'; import assert from 'node:assert/strict'; assert.ok(value > 0); assert.equal(process.env.ANTHROPIC_API_KEY, undefined);\n");
  const files = [{ path: 'value.js', content: 'export const value = 1;\n' }];
  await verifyInContainer(root, SPEC, files, { result: 'Draft', files: [{ path: 'value.js', content: 'export const value = 2;\n' }] });
  await assert.rejects(verifyInContainer(root, SPEC, files, { result: 'Broken', files: [{ path: 'value.js', content: 'export const value = -1;\n' }] }));
  await rm(join(root, 'test'), { recursive: true });
  await assert.rejects(verifyInContainer(root, SPEC, files, { result: 'No tests', files: [{ path: 'value.js', content: 'export const value = 2;\n' }] }), /passing tests/);
});


test('runner rejection reports a safe diagnostic without echoing a credential', async t => {
  const { h } = await setup(t);
  const r = await h.request('/api/executor/claim', { method: 'POST', body: { decisionId: 1 }, headers: { Authorization: 'Bearer secret-do-not-log' } });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'identity-invalid');
  assert(!JSON.stringify(r.json).includes('secret-do-not-log'));
});

test('identity failures identify the exact phase without disclosing native errors or consuming approval', async t => {
  const { h, approve } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  const token = await h.runnerToken({ event_name: 'workflow_dispatch' });
  const baseline = JSON.stringify(h.db.prepare('SELECT * FROM executions').all());
  const comments = JSON.stringify(h.comments(4));
  const realFetch = globalThis.fetch;
  const subtle = globalThis.crypto.subtle;
  const nativeVerify = subtle.verify;
  const nativeImport = subtle.importKey;
  const secret = 'synthetic-private-error-do-not-disclose';
  const cases = [
    ['signing-key-fetch-failed', async () => { throw new Error(secret); }],
    ['identity-service-unavailable', async () => new Response(secret, { status: 403 })],
    ['signing-key-response-invalid', async () => new Response(secret)],
    ['signing-key-response-invalid', async () => Response.json({ keys: null })],
    ['signing-key-unknown', async () => Response.json({ keys: [] })],
    ['signing-key-import-failed', realFetch, 'import'],
    ['signature-verification-failed', realFetch, 'verify'],
  ];
  try {
    for (const [code, fetcher, brokenCrypto] of cases) {
      globalThis.fetch = fetcher;
      subtle.importKey = brokenCrypto === 'import' ? async () => { throw new Error(secret); } : nativeImport;
      subtle.verify = brokenCrypto === 'verify' ? async () => { throw new Error(secret); } : nativeVerify;
      const r = await h.request('/api/executor/probe', { method: 'POST', body: { decisionId: id }, headers: { Authorization: 'Bearer ' + token } });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, code);
      assert.ok(!JSON.stringify(r.json).includes(secret));
      assert.ok(!JSON.stringify(r.json).includes(token));
      assert.equal(JSON.stringify(h.db.prepare('SELECT * FROM executions').all()), baseline);
      assert.equal(JSON.stringify(h.comments(4)), comments);
    }
  } finally { globalThis.fetch = realFetch; subtle.verify = nativeVerify; subtle.importKey = nativeImport; }
  const malformed = await h.request('/api/executor/probe', { method: 'POST', body: { decisionId: id }, headers: { Authorization: 'Bearer e30.invalid.signature' } });
  assert.equal(malformed.json.code, 'identity-invalid');
  const parts = token.split('.'); parts[1] = Buffer.from(JSON.stringify({ aud: 'forged' })).toString('base64url');
  const tampered = await h.request('/api/executor/probe', { method: 'POST', body: { decisionId: id }, headers: { Authorization: 'Bearer ' + parts.join('.') } });
  assert.equal(tampered.json.code, 'signature-invalid');
  assert.deepEqual(h.anthropicCalls, []);
});

test('signing-key fetch uses Worker-supported manual redirects and rejects redirect responses', async t => {
  const { h, approve } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  const token = await h.runnerToken({ event_name: 'workflow_dispatch' });
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://token.actions.githubusercontent.com/.well-known/jwks');
    // Native Workers fetch throws for redirect:error; the Node harness does not.
    assert.equal(init.redirect, 'manual');
    calls++;
    return new Response(null, { status: 302, headers: { location: 'https://untrusted.test/keys' } });
  };
  try {
    const r = await h.request('/api/executor/probe', { method: 'POST', body: { decisionId: id },
      headers: { Authorization: 'Bearer ' + token } });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'identity-service-unavailable');
    assert.equal(calls, 1, 'redirect destination was not requested');
    assert.equal(h.db.prepare('SELECT status FROM executions').get().status, 'queued');
    assert.equal(h.comments(4).length, 1);
    assert.deepEqual(h.anthropicCalls, []);
  } finally { globalThis.fetch = realFetch; }
});



test('stale queue credential uses a valid owner session for read-only diagnosis without reviving expired work', async t => {
  const { h, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  h.db.prepare('UPDATE executions SET status = ?, expires_at = ? WHERE decision_id = ?').run('blocked', 1, id);
  h.repos.Gameshed.authResponses = { ghu_testtoken: { status: 401 } };
  await h.signIn('ghu_freshowner');
  h.repos.Gameshed.runEvent = 'workflow_dispatch';
  const before = h.db.prepare('SELECT * FROM executions').all();
  const comments = JSON.stringify(h.comments(4));
  const result = await api('/probe', { decisionId: id }, { event_name: 'workflow_dispatch' });
  assert.equal(result.status, 'diagnosed');
  assert.equal(result.expired, true);
  assert.equal(result.queueStatus, 'blocked');
  assert.deepEqual(h.db.prepare('SELECT * FROM executions').all(), before);
  assert.equal(JSON.stringify(h.comments(4)), comments);
  assert.deepEqual(h.anthropicCalls, []);
  await assert.rejects(api('/claim', { decisionId: id }), /consumed/);
});

test('queued work can claim with a fresh owner session but still rejects altered approval scope', async t => {
  const { h, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  h.repos.Gameshed.authResponses = { ghu_testtoken: { status: 401 } };
  await h.signIn('ghu_freshowner');
  h.repos.Gameshed.issues[2].body += ' changed';
  await assert.rejects(api('/claim', { decisionId: id }));
  h.repos.Gameshed.issues[2].body = h.repos.Gameshed.issues[2].body.slice(0, -8);
  const claim = await api('/claim', { decisionId: id });
  assert.equal(claim.decisionId, id);
  assert.equal(h.comments(4).filter(c => c.body.includes('"type":"started"')).length, 1);
  assert.deepEqual(h.anthropicCalls, []);
});

test('expired sessions cannot repair credentials and original approval expiry still prevents claim', async t => {
  const { h, approve, api } = await setup(t);
  const id = (await approve()).json.workflow.decisionId;
  h.repos.Gameshed.authResponses = { ghu_testtoken: { status: 401 } };
  await h.signIn('ghu_freshowner');
  h.db.prepare('UPDATE sessions SET expires_at = 1').run();
  h.repos.Gameshed.runEvent = 'workflow_dispatch';
  const result = await h.request('/api/executor/probe', { method: 'POST', body: { decisionId: id }, headers: { Authorization: 'Bearer ' + await h.runnerToken({ event_name: 'workflow_dispatch' }) } });
  assert.equal(result.json.code, 'github-sign-in-required');
  await h.signIn('ghu_freshowner');
  h.db.prepare('UPDATE executions SET expires_at = 1').run();
  await assert.rejects(api('/claim', { decisionId: id }), /expired/);
  assert.equal(h.comments(4).length, 1);
  assert.deepEqual(h.anthropicCalls, []);
});

test('wrong owner and permission denial fail closed without credential fallback', async t => {
  for (const denied of [{ status: 403 }, { status: 200, user: { id: 123, login: 'other' } }]) {
    const { h, approve, api } = await setup(t);
    const id = (await approve()).json.workflow.decisionId;
    h.repos.Gameshed.authResponses = { ghu_testtoken: denied };
    await h.signIn('ghu_freshowner');
    await assert.rejects(api('/claim', { decisionId: id }));
    assert.equal(h.comments(4).length, 1);
    assert.deepEqual(h.anthropicCalls, []);
    h.restore();
  }
});


test('generation reports safe distinct phases, tracks inference attempts and never retries', async t => {
  const secret = 'private-provider-text-sk-ant-not-for-publication';
  const cases = [
    { code: 'token-count-http-401', attempted: false, reply: () => new Response(secret, { status: 401 }) },
    { code: 'budget-preflight', attempted: false, reply: () => Response.json({ input_tokens: 999999 }) },
    { code: 'inference-http-429', attempted: true, reply: url => url.endsWith('/count_tokens') ? Response.json({ input_tokens: 1000 }) : new Response(secret, { status: 429 }) },
    { code: 'inference-request', attempted: true, reply: url => { if (url.endsWith('/count_tokens')) return Response.json({ input_tokens: 1000 }); throw new Error(secret); } },
    { code: 'completion-stop', attempted: true, answer: { stop_reason: 'max_tokens', content: [] } },
    { code: 'output-json', attempted: true, answer: { stop_reason: 'end_turn', content: [{ type: 'text', text: secret }] } },
    { code: 'output-scope', attempted: true, answer: { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ result: 'Review', files: [{ path: 'outside.js', content: secret }] }) }] } },
    { code: 'next-decision', attempted: true, answer: { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ result: 'Review', files: [], nextDecision: { title: secret } }) }] } },
  ];
  for (const scenario of cases) {
    const { h, approve, api } = await setup(t, { spec: { ...SPEC, profile: 'source-review' } });
    const id = (await approve()).json.workflow.decisionId;
    let inferenceCalls = 0;
    const response = async url => {
      if (!url.endsWith('/count_tokens')) inferenceCalls++;
      return scenario.reply ? scenario.reply(url) : url.endsWith('/count_tokens') ? Response.json({ input_tokens: 1000 }) : Response.json(scenario.answer);
    };
    await assert.rejects(run({ decisionId: id, api, apiKey: 'fake', provider: response }));
    const blocked = h.comments(4).map(c => c.body).find(b => b.includes('"type":"blocked"'));
    assert.ok(blocked.includes('Generation diagnostic: ' + scenario.code + '.'));
    assert.ok(!blocked.includes(secret));
    assert.ok(blocked.includes(scenario.attempted ? 'One inference request was attempted' : 'Claude inference was not attempted'));
    assert.equal(inferenceCalls, scenario.attempted ? 1 : 0);
    assert.equal(h.comments(4).filter(c => c.body.includes('"type":"completed"')).length, 0);
    h.restore();
  }
});

test('no-cost approval returns independently verified source evidence once', async t => {
  const spec = { ...SPEC, paths: ['alfred/README.md'], profile: 'no-cost-source-check', maxMicrousd: 0 };
  const { h, session, approve, api } = await setup(t, { spec });
  const approval = await approve();
  assert.equal(approval.status, 200);
  const decisionId = approval.json.workflow.decisionId;
  const before = h.repos.Gameshed.issues.length;
  const evidence = await runNoCostSourceCheck({ decisionId, api });
  assert.equal(evidence.sourceSha, spec.sha);
  assert.equal(evidence.path, 'alfred/README.md');
  assert.match(evidence.digest, /^[a-f0-9]{64}$/);
  const workspace = await h.request('/api/workspace', { session });
  const item = workspace.json.workflows.find(x => x.number === 4);
  assert.equal(item.status, 'verified');
  assert.match(item.result, /no model request/);
  assert.match(item.result, new RegExp(evidence.digest));
  assert.doesNotMatch(item.result, /Synthetic Alfred source/);
  assert.equal(h.repos.Gameshed.issues.length, before);
  await assert.rejects(api('/claim', { decisionId }), /already been consumed/);
  await api('/finish', { decisionId, phase: 'no-cost-result', evidence });
  assert.equal(h.comments(4).filter(c => c.body.includes('"type":"completed"')).length, 1);
  assert.deepEqual(h.blocked, []);
});

test('no-cost result requires the matching decision, revision and independently checked digest', async t => {
  const spec = { ...SPEC, paths: ['alfred/README.md'], profile: 'no-cost-source-check', maxMicrousd: 0 };
  const { h, approve, api } = await setup(t, { spec });
  const decisionId = (await approve()).json.workflow.decisionId;
  await assert.rejects(runNoCostSourceCheck({ decisionId, api: (route, body) => {
    return api(route, route === '/finish' ? { ...body, evidence: { ...body.evidence, digest: '0'.repeat(64) } } : body);
  } }));
  assert.equal(h.comments(4).filter(c => c.body.includes('"type":"completed"')).length, 0);
});

test('workflow routes an exact no-cost owner choice away from the provider step', async () => {
  const { executionMode } = await import('../runner/trigger-gate.mjs');
  const spec = { ...SPEC, paths: ['alfred/README.md'], profile: 'no-cost-source-check', maxMicrousd: 0 };
  const owner = { id: 287470662 };
  const option = { id: 'check', label: 'Check the source', detail: 'Verify one document', execution: spec };
  const choice = { type: 'choice', option: option.id, label: option.label, detail: option.detail };
  const payload = {
    repository: { full_name: 'Mancave-Industries/Gameshed' },
    issue: { state: 'open', user: owner, body: PROPOSAL + JSON.stringify({ project: 'Alfred', options: [option] }) },
    comment: { user: owner, body: EVENT + JSON.stringify(choice) },
  };
  assert.equal(executionMode(payload), 'no-cost');
  assert.equal(executionMode({ ...payload, comment: { ...payload.comment, user: { id: 1 } } }), 'none');
  assert.equal(executionMode({ ...payload, comment: { ...payload.comment, body: EVENT + JSON.stringify({ ...choice, detail: 'different' }) } }), 'none');
  assert.equal(executionMode({ ...payload, issue: { ...payload.issue, state: 'closed' } }), 'none');
  assert.equal(executionMode({ ...payload, issue: { ...payload.issue, body: PROPOSAL + JSON.stringify({ project: 'Alfred', options: [{ ...option, execution: SPEC }] }) } }), 'paid');
});

test('a no-cost source claim cannot download a repository archive', async t => {
  const spec = { ...SPEC, paths: ['alfred/README.md'], profile: 'no-cost-source-check', maxMicrousd: 0 };
  const { h, approve, api } = await setup(t, { spec });
  const decisionId = (await approve()).json.workflow.decisionId;
  await api('/claim', { decisionId });
  const response = await h.request('/api/executor/source', {
    method: 'POST', body: { decisionId }, headers: { Authorization: 'Bearer ' + await h.runnerToken() },
  });
  assert.equal(response.status, 403);
  assert.match(response.json.error, /only the approved file/);
  assert.deepEqual(h.blocked, []);
});
