// Mobile browser tests for Alfred's calm home screen, against the real Worker
// running entirely offline (see harness.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { createHarness, liveFixtures } from './harness.mjs';
import { run } from '../runner/run.mjs';

let playwright = null;
try { playwright = createRequire(import.meta.url)('playwright'); } catch {}
const shots = process.env.ALFRED_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });

let port = 8790;
async function open(t, options = {}) {
  const origin = 'http://localhost:' + port++;
  const { keepWorkflowProjects = false, ...harnessOptions } = options;
  const repos = harnessOptions.repos ?? liveFixtures();
  const marker = '<!-- alfred-workflow:v1 -->\n';
  if (!keepWorkflowProjects) {
    for (const issue of repos.Gameshed.issues.filter(item => item.body?.startsWith(marker))) {
      const proposal = JSON.parse(issue.body.slice(marker.length));
      proposal.project = 'Alfred';
      issue.body = marker + JSON.stringify(proposal);
    }
  }
  const h = await createHarness({ origin, ...harnessOptions, repos });
  const server = await h.serve();
  t.after(async () => { server.close(); h.restore(); });
  const browser = await playwright.chromium.launch({
    executablePath: process.env.ALFRED_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });
  t.after(async () => { await browser.close(); });
  const session = await h.signIn();
  const context = await browser.newContext({
    ...playwright.devices['iPhone 13'],
    extraHTTPHeaders: { Cookie: '__Host-alfred_session=' + session },
  });
  context.setDefaultTimeout(8000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(origin + '/');
  await page.locator('#workspace:not([hidden])').waitFor();
  return { h, page, errors };
}

const shot = (page, name) => shots
  ? page.screenshot({ path: shots + '/' + name + '.png', fullPage: true })
  : null;

test('paused project workflows do not appear as current Alfred work', { skip: !playwright }, async t => {
  const { page } = await open(t, { keepWorkflowProjects: true });
  await page.locator('#attention-card').getByText('No decision waiting for you', { exact: true }).waitFor();
  assert.equal(await page.locator('#attention-card').getByText('Choose the first Biology lesson to review', { exact: true }).count(), 0);
  await page.locator('#doing-card').getByText('Projects still have work to do', { exact: true }).waitFor();
});

test('an uncertain old capture stays dismissible without becoming a new decision', { skip: !playwright }, async t => {
  const { h, page } = await open(t, {
    keepWorkflowProjects: true,
    anthropic: async () => Response.json({
      content: [{ type: 'text', text: 'not valid JSON' }],
      usage: { input_tokens: 100, output_tokens: 10 },
      stop_reason: 'end_turn',
    }),
  });
  await page.fill('#capture-text', 'Prepare a short update');
  await page.getByRole('button', { name: 'Check and report' }).click();
  await page.getByText('Claude did not confirm a result. No automatic retry.').waitFor();
  await page.locator('#attention-card').getByText('No decision waiting for you', { exact: true }).waitFor();
  await page.locator('#inbox-drawer').getByText('Captured items', { exact: false }).click();
  await page.locator('#inbox-list').getByRole('button', { name: 'Clear' }).waitFor();
  assert.equal(h.anthropicCalls.length, 1);
});

test('another decision is reachable without accepting a result; unchanged polls preserve controls', { skip: !playwright }, async t => {
  const { page } = await open(t);
  const picker = page.getByLabel('Choose another item', { exact: true });
  const options = await picker.locator('option').evaluateAll(nodes => nodes.map(n => ({ value: n.value, text: n.textContent })));
  assert.ok(options.length > 1);
  await picker.selectOption(options.at(-1).value);
  const card = page.locator('#attention-card .focus-card');
  assert.equal(await card.getAttribute('data-card'), options.at(-1).value);
  await page.evaluate(() => { window.originalCard = document.querySelector('#attention-card .focus-card'); });
  const refresh = page.waitForResponse(response => response.url().endsWith('/api/workspace'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await refresh;
  await page.waitForFunction(() => document.querySelector('#freshness').textContent.startsWith('Checked'));
  assert.equal(await page.evaluate(() => window.originalCard === document.querySelector('#attention-card .focus-card')), true);
  await shot(page, 'choose-another-item');
});

test('Alfred is the primary decision; reject and project reports do not call a model', { skip: !playwright }, async t => {
  const repos = liveFixtures();
  const marker = '<!-- alfred-workflow:v1 -->\n';
  const proposal = JSON.parse(repos.Gameshed.issues[2].body.slice(marker.length));
  proposal.project = 'Alfred';
  repos.Gameshed.issues[2].body = marker + JSON.stringify(proposal);
  const { h, page } = await open(t, { repos, keepWorkflowProjects: true });
  assert.equal(await page.locator('#attention-card .focus-card').getAttribute('data-card'), 'wf-4');
  await page.locator('#attention-card').getByRole('button', { name: /Reject:/ }).click();
  await page.locator('#home-status').getByText('Recommendation rejected. No work was approved.').waitFor();
  assert.equal(h.repos.Gameshed.issues[2].state, 'closed');
  assert.equal(h.comments(4).some(c => c.body.includes('"type":"choice"')), false);
  await page.locator('#project-list').getByText('Alfred', { exact: true }).click();
  await page.getByRole('button', { name: 'Progress report: Alfred', exact: true }).click();
  await page.locator('#thread').getByText('Alfred — progress report', { exact: true }).waitFor();
  assert.equal(h.anthropicCalls.length, 0);
});

async function ask(page, text) {
  await page.getByRole('button', { name: 'Ask Alfred' }).click();
  await page.fill('#say', text);
  await page.press('#say', 'Enter');
}

test('mobile home shows one current item, one action and collapsed secondary information', { skip: !playwright }, async t => {
  const { h, page, errors } = await open(t);
  await page.getByRole('heading', { name: 'Happening now' }).waitFor();
  await page.getByRole('heading', { name: 'Needs me' }).waitFor();
  const attention = page.locator('#attention-card');
  await attention.getByRole('heading', { name: 'Choose the first Biology lesson to review' }).waitFor();
  assert.equal(await attention.getByRole('heading', { name: 'Choose the next Osmosis readiness step' }).count(), 0);
  await attention.getByRole('button', { name: 'Accept result' }).waitFor();
  await attention.getByRole('button', { name: 'Send back' }).waitFor();
  assert.equal(await page.locator('#recent-section').evaluate(node => node.open), false);
  assert.equal(await page.locator('#project-list > li').count(), 5);
  assert.equal(await page.locator('.stepper').count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(page, '1-simple-home');
  assert.deepEqual(errors, []);
  assert.deepEqual(h.blocked, []);
});

test('accepting a result reveals the next decision with three plain actions', { skip: !playwright }, async t => {
  const { h, page } = await open(t);
  await page.getByRole('button', { name: 'Accept result' }).click();
  await page.getByText('Result accepted. That loop is closed.').waitFor();
  const attention = page.locator('#attention-card');
  await attention.getByRole('heading', { name: 'Choose the next Osmosis readiness step' }).waitFor();
  await attention.getByRole('button', { name: /Approve: Tighten Osmosis wording first/ }).waitFor();
  await attention.getByText('The Osmosis review is complete.', { exact: true }).waitFor();
  assert.equal(await attention.getByText(/Prepare a reversible draft-only fix/).isVisible(), false);
  await attention.getByText('Implementation details', { exact: true }).click();
  await attention.getByText(/Prepare a reversible draft-only fix/).waitFor();
  await attention.getByText('DISCUSS', { exact: true }).waitFor();
  await attention.getByRole('button', { name: /Reject:/ }).waitFor();
  assert.match(h.comments(3).at(-1).body, /"type":"verified","decisionId":6772342268,"by":"owner"/);
  await shot(page, '2-next-decision');
});

test('Other options reveals trade-offs and an alternate choice', { skip: !playwright }, async t => {
  const { h, page } = await open(t);
  await page.getByRole('button', { name: 'Accept result' }).click();
  const attention = page.locator('#attention-card');
  await attention.getByText('DISCUSS', { exact: true }).click();
  await attention.getByRole('heading', { name: 'Test the practical flow first' }).waitFor();
  await attention.getByRole('button', { name: 'Choose Test the practical flow first' }).click();
  await page.getByText('Recorded “Test the practical flow first”. No Claude task was started.').waitFor();
  assert.match(h.comments(4).at(-1).body, /"option":"test-osmosis-practical"/);
  await page.locator('#doing-card').getByText('Projects still have work to do').waitFor();
  await page.locator('#doing-card').getByText(/does not mean your projects are finished/).waitFor();
  await shot(page, '3-approved');
});

test('Ask Alfred stays secondary and typed approval still requires confirmation', { skip: !playwright }, async t => {
  const { h, page } = await open(t);
  await page.getByRole('button', { name: 'Accept result' }).click();
  await ask(page, 'go with the practical flow');
  const dialog = page.locator('#ask');
  await dialog.getByText('Confirm this choice:', { exact: true }).waitFor();
  assert.equal(h.comments(4).length, 0, 'typing alone records nothing');
  await dialog.getByRole('button', { name: 'Confirm: Test the practical flow first' }).click();
  await dialog.getByText('Recorded “Test the practical flow first”. No Claude task was started.').waitFor();
  assert.match(h.comments(4).at(-1).body, /"option":"test-osmosis-practical"/);
});

test('a result can be sent back only with a note', { skip: !playwright }, async t => {
  const repos = liveFixtures();
  const marker = '<!-- alfred-workflow:v1 -->\n';
  const proposal = JSON.parse(repos.Gameshed.issues[1].body.slice(marker.length));
  proposal.project = 'Alfred';
  repos.Gameshed.issues[1].body = marker + JSON.stringify(proposal);
  const { h, page } = await open(t, { repos });
  const attention = page.locator('#attention-card');
  await attention.getByRole('button', { name: 'Send back' }).click();
  await attention.getByRole('button', { name: 'Send back with note' }).click();
  await attention.getByText('Say briefly what needs fixing.').waitFor();
  await attention.getByLabel('What needs fixing?').fill('The physical iPhone check is still missing.');
  await attention.getByRole('button', { name: 'Send back with note' }).click();
  await page.getByText('Sent back with your note.').waitFor();
  assert.match(h.comments(3).at(-1).body, /"type":"verification_failed".*"result":"The physical iPhone check is still missing."/);
  await page.locator('#blocked-section > summary').click();
  await page.locator('#blocked-list').getByText('Sent back').waitFor();
});

test('projects and conversation remain available on demand', { skip: !playwright }, async t => {
  const { h, page } = await open(t);
  await page.getByRole('button', { name: 'Update all', exact: true }).click();
  const all = page.locator('#thread');
  await all.getByText('All projects — progress report', { exact: true }).waitFor();
  const allText = await all.textContent();
  assert.match(allText, /Science Buddy/);
  assert.match(allText, /Development paused while Alfred is finished\./);
  assert.equal(h.anthropicCalls.length, 0);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('#project-list').getByText('Science Buddy', { exact: true }).click();
  await page.getByRole('button', { name: 'Progress report: Science Buddy' }).waitFor();
  await ask(page, 'how is science buddy doing?');
  const reply = page.locator('.message.alfred').last();
  await reply.getByText('Science Buddy — progress report', { exact: true }).waitFor();
  await shot(page, '4-projects-and-ask');
});

test('Later advances the queue and keeps the deferred choice available without reviving old project approvals', { skip: !playwright }, async t => {
  const { h, page } = await open(t);
  await page.getByRole('button', { name: 'Accept result' }).click();
  await ask(page, 'later');
  await page.locator('#ask').getByRole('button', { name: 'Save for later' }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('#home-status').getByText('Saved for later.', { exact: true }).waitFor();
  await page.locator('#attention-card').getByText('No decision waiting for you', { exact: true }).waitFor();
  assert.equal(h.repos['risk-assessment-songbook'].issues[0].body.includes('Answer:'), false);
  await page.locator('#later-section > summary').click();
  await page.locator('#later-list > li > details > summary').click();
  await page.locator('#later-list').getByRole('button', { name: 'Approve: Tighten Osmosis wording first' }).click();
  await page.getByText('Recorded “Tighten Osmosis wording first”. No Claude task was started.', { exact: true }).waitFor();
  assert.match(h.comments(4).at(-1).body, /"option":"tighten-osmosis"/);
});

test('background refresh preserves a note and unreadable workflows never claim an empty queue', { skip: !playwright }, async t => {
  const { page } = await open(t);
  await page.getByRole('button', { name: 'Send back', exact: true }).click();
  const note = page.getByLabel('What needs fixing?');
  await note.fill('Keep this unfinished note');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForResponse(response => response.url().endsWith('/api/workspace'));
  assert.equal(await note.inputValue(), 'Keep this unfinished note');
  await page.route('**/api/workspace', async route => {
    const response = await route.fetch();
    const body = await response.json();
    body.workflows = null;
    await route.fulfill({ response, json: body });
  });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.locator('#attention-card').getByText('Couldn’t read your decisions. Refresh to try again.', { exact: true }).waitFor();
  assert.equal(await page.locator('#attention-card').getByText('Nothing needs you', { exact: true }).count(), 0);
});

test('unknown questions offer Claude only on request', { skip: !playwright }, async t => {
  const anthropic = () => new Response(JSON.stringify({
    content: [{ type: 'text', text: 'Science Buddy is the only active workflow.' }],
    usage: { input_tokens: 900, output_tokens: 20 },
    stop_reason: 'end_turn',
  }), { headers: { 'Content-Type': 'application/json' } });
  const { h, page } = await open(t, { anthropic });
  await ask(page, 'Which project has the most risk this month?');
  const offer = page.locator('.message.alfred').last();
  await offer.getByRole('button', { name: 'Ask Claude' }).waitFor();
  assert.equal(h.anthropicCalls.length, 0);
  await offer.getByRole('button', { name: 'Ask Claude' }).click();
  await page.getByText('Science Buddy is the only active workflow.').waitFor();
  assert.equal(h.anthropicCalls.length, 1);
  assert.deepEqual(h.blocked, []);
});

test('signed-out visitors see one clear sign-in action', { skip: !playwright }, async t => {
  const origin = 'http://localhost:' + port++;
  const h = await createHarness({ origin });
  const server = await h.serve();
  t.after(async () => { server.close(); h.restore(); });
  const browser = await playwright.chromium.launch({
    executablePath: process.env.ALFRED_CHROMIUM || undefined,
    args: ['--no-sandbox'],
  });
  t.after(async () => { await browser.close(); });
  const page = await browser.newPage();
  await page.goto(origin + '/');
  await page.getByRole('button', { name: 'Sign in with GitHub' }).waitFor();
  assert.equal(await page.locator('#workspace').isHidden(), true);
});

test('automatic loop keeps cost, execution, checked result and next decision intact', { skip: !playwright }, async t => {
  const repos = liveFixtures();
  repos.Gameshed.comments[3].push({
    id: 6900000000,
    body: '<!-- alfred-workflow-event:v1 -->\n' + JSON.stringify({
      type: 'verified', decisionId: 6772342268, by: 'owner',
    }),
  });
  repos.Gameshed.sources = { 'README.md': '# Synthetic source\n' };
  const marker = '<!-- alfred-workflow:v1 -->\n';
  const proposal = JSON.parse(repos.Gameshed.issues[2].body.slice(marker.length));
  proposal.options[0].execution = {
    repo: 'Gameshed',
    sha: 'b'.repeat(40),
    paths: ['README.md'],
    profile: 'source-review',
    maxMicrousd: 200000,
  };
  repos.Gameshed.issues[2].body = marker + JSON.stringify(proposal);
  const { h, page } = await open(t, { repos, execution: true });
  await page.locator('#attention-card').getByText('One model request · US$0.20 maximum', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Approve: Tighten Osmosis wording first · US$0.20 max' }).click();
  await page.getByText('Approved “Tighten Osmosis wording first”. Alfred will report back here.').waitFor();
  const decisionId = h.comments(4)[0].id;
  const executorApi = async (path, body) => {
    const response = await h.request('/api/executor' + path, {
      method: 'POST',
      body,
      headers: { Authorization: 'Bearer ' + await h.runnerToken() },
    });
    assert.equal(response.status, 200, response.text);
    return response.json;
  };
  const nextDecision = {
    title: 'Choose the next synthetic review',
    summary: 'The source check is complete; accuracy remains a human check.',
    options: [
      { id: 'check', label: 'Check the result', detail: 'Recommended. Read the result before another task.' },
      { id: 'wait', label: 'Wait for more evidence', detail: 'Make no release changes.' },
    ],
  };
  await run({
    decisionId,
    api: executorApi,
    apiKey: 'fake',
    provider: async url => url.endsWith('/count_tokens')
      ? Response.json({ input_tokens: 1000 })
      : Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({
          result: 'The synthetic source review finished. Factual accuracy remains unverified.',
          files: [],
          nextDecision,
        }) }],
      }),
  });
  await page.reload();
  await page.getByRole('heading', { name: nextDecision.title }).waitFor();
  assert.equal(await page.locator('.stepper').count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(page, '5-automatic-loop');
});


test('iPhone capture + Do it saves and displays a real private Claude draft', { skip: !playwright }, async t => {
  const { h, page, errors } = await open(t, { anthropic: async () => Response.json({
    content: [{ type: 'text', text: JSON.stringify({
      status: 'ready', result: 'Turn ordinary cans into extraordinary Christmas gifts.', nextStep: '',
    }) }],
    usage: { input_tokens: 200, output_tokens: 70 }, stop_reason: 'end_turn',
  }) });
  await page.locator('#capture-text').fill('Draft an original Christmas candle slogan for MCI');
  await page.locator('#action-preview').getByText('CREATE A RESULT', { exact: true }).waitFor();
  await page.locator('#capture-form').getByRole('button', { name: 'Create result' }).click();
  await page.locator('#capture-status').getByText('Result finished. Open it below.').waitFor();
  await page.locator('#inbox-drawer').evaluate(el => { el.open = true; });
  await page.locator('#inbox-drawer').getByText('Draft an original Christmas candle slogan for MCI').waitFor();
  await page.getByText('Finished — view result').click();
  await page.getByText('Turn ordinary cans into extraordinary Christmas gifts.').waitFor();
  assert.equal(h.anthropicCalls.length, 1);
  assert.equal(h.db.prepare('SELECT status FROM brain_work').get().status, 'ready');
  assert.deepEqual(errors, []);
});

test('iPhone mind-map request becomes a visual result and never a Needs me blocker', { skip: !playwright }, async t => {
  const { h, page, errors } = await open(t, {
    keepWorkflowProjects: true,
    anthropic: async () => { throw new Error('The local mind map must not call Claude'); },
  });
  await page.locator('#capture-text').fill('Mind map visual for all of this so I can avoid forgetting my ideas');
  await page.locator('#action-preview').getByText('CREATE A VISUAL', { exact: true }).waitFor();
  await page.locator('#capture-form').getByRole('button', { name: 'Create visual' }).click();
  await page.locator('#capture-status').getByText('Visual created. Open it below.').waitFor();
  await page.locator('#inbox-drawer').evaluate(el => { el.open = true; });
  const visual = page.getByRole('link', { name: 'Open visual' });
  await visual.waitFor();
  assert.equal(await visual.getAttribute('target'), '_blank');
  const visualResponse = await page.evaluate(async href => {
    const response = await fetch(href, { credentials: 'same-origin' });
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
  }, await visual.getAttribute('href'));
  assert.equal(visualResponse.status, 200);
  assert.match(visualResponse.type, /^image\/svg\+xml/);
  assert.match(visualResponse.body, /<svg/);
  assert.match(visualResponse.body, /<path/);
  assert.match(visualResponse.body, /GitHub OAuth and REST API/);
  await page.locator('#attention-card').getByText('No decision waiting for you', { exact: true }).waitFor();
  assert.equal(h.anthropicCalls.length, 0);
  assert.deepEqual(errors, []);
});

test('the instruction box explains automatic safe build routing and voice can dictate', { skip: !playwright }, async t => {
  const { h, page, errors } = await open(t, {
    keepWorkflowProjects: true,
    anthropic: async () => { throw new Error('Build capture must not call the text model'); },
  });
  await page.evaluate(() => {
    class FakeRecognition {
      start() {
        this.onstart?.();
        this.onresult?.({ results: [{ 0: { transcript: 'Build a new Alfred voice feature' } }] });
        this.onend?.();
      }
      stop() { this.onend?.(); }
    }
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;
  });
  await page.getByRole('button', { name: 'Speak instruction' }).click();
  assert.equal(await page.locator('#capture-text').inputValue(), 'Build a new Alfred voice feature');
  await page.locator('#action-preview').getByText('BUILD / CHANGE REQUEST', { exact: true }).waitFor();
  await page.locator('#action-preview').getByText(/Safe work starts through the controlled runner/).waitFor();
  await page.getByRole('button', { name: 'Start build request' }).click();
  await page.locator('#capture-status').getByText('Result finished. Open it below.').waitFor();
  await page.locator('#inbox-drawer').evaluate(el => { el.open = true; });
  await page.getByText('Finished — view result', { exact: true }).click();
  await page.getByText(/prepared build request/).waitFor();
  await page.locator('#attention-card').getByRole('heading', { name: /Build Alfred:/ }).waitFor();
  await page.locator('#attention-card').getByText('Implementation details', { exact: true }).click();
  await page.locator('#attention-card').getByText(/maximum US\$0\.20/).waitFor();
  assert.equal(h.anthropicCalls.length, 0);
  assert.deepEqual(errors, []);
});

test('digital operations on iPhone renders actual response fields and filters issues', { skip: !playwright }, async t=>{
  const {page}=await open(t);
  const known={checkedAt:'2027-01-02T01:00:00Z',today:'2027-01-02',entries:[
    {id:'quyptick',name:'QUYPTICK',status:'warn',repoUrl:'https://github.com/Mancave-Industries/Quyptick',url:'https://mancaveindustries.store/Quyptick/',checks:[{label:'Content buffer',status:'warn',detail:'22 contiguous future dates.'}],daily:{today:'2027-01-02',reserve:22,through:'2027-01-24',archive:2}},
    {id:'shed',name:'Game Shed',status:'pass',repoUrl:'https://github.com/Mancave-Industries/Gameshed',checks:[]},
    {id:'deceivers',name:'Deceivers',status:'held',repoUrl:'https://github.com/Mancave-Industries/Deceivers',checks:[]}
  ]};
  await page.route('**/api/digital-health',route=>route.fulfill({json:known}));
  await page.getByRole('link',{name:'Digital operations →'}).click();
  await page.getByText('22 future puzzles',{exact:true}).waitFor();
  assert.equal(await page.locator('#digital-products article').count(),3);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.getByRole('button',{name:'Issues only'}).click();
  assert.equal(await page.locator('#digital-products article').count(),1);
  assert.equal(await page.locator('#digital-products h3').textContent(),'QUYPTICK');
  await page.getByRole('button',{name:'Refresh'}).click();
  await page.getByRole('button',{name:'Refresh'}).waitFor();
  assert.equal(await page.locator('#digital-products article').count(),1);
  await shot(page,'digital-operations');
});
