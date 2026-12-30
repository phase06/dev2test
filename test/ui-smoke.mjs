// Drives the real UI in a browser against two runtimes ("local" + "remote VM") and a mock provider.
//   npm run build && node test/ui-smoke.mjs [screenshot-dir]
import { execFileSync, fork } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-provider.mjs';
import { HTTPS_HERE, startFakeOAuth } from './fake-oauth.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'crew-shots-'));
fs.mkdirSync(out, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ui-'));
const kids = [];
const oauth = await startFakeOAuth();
const startRuntime = (name, port = 0) =>
  new Promise((resolve) => {
    const c = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', String(port), '--name', name], { env: { ...process.env, CREW_HOME: path.join(tmp, name), FAKE_HTTPS: oauth.base }, execArgv: ['--import', `data:text/javascript,${encodeURIComponent(HTTPS_HERE)}`], silent: true });
    kids.push(c);
    c.on('message', (m) => m.ready && resolve({ url: `http://127.0.0.1:${m.port}`, token: m.token, child: c, port: m.port }));
  });

const mock = await startMock();
const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`;
const local = await startRuntime('my-laptop');
const remote = await startRuntime('build-vm');
const browser = await chromium.launch();
const errors = [];
let step = 0;
let page;
const shot = async (name) => page.screenshot({ path: path.join(out, `${String(++step).padStart(2, '0')}-${name}.png`) });

async function addProvider() {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Add provider' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.locator('select').first().selectOption({ label: 'Anthropic' });
  await dlg.getByLabel('claude-sonnet-5-6 input price').waitFor();
  // The dialog fetches the built-in prices after it opens.
  let builtIn;
  const priced = () => builtIn?.length >= 3 && builtIn.every((p) => /^[\d.]+ in$/.test(p));
  for (const end = Date.now() + 10_000; !priced() && Date.now() < end; await page.waitForTimeout(50))
    builtIn = await dlg.getByLabel(/ input price$/).evaluateAll((all) => all.map((i) => i.placeholder));
  if (!priced()) throw new Error(`Suggested Claude models without a built-in price: ${builtIn}`);
  await dlg.locator('select').first().selectOption({ label: 'GitHub Copilot CLI' });
  const save = dlg.getByRole('button', { name: 'Save', exact: true });
  if (!(await save.isEnabled())) throw new Error('A Copilot plan needs no address or key');
  await shot('copilot-plan');
  await dlg.getByLabel('Models come from').selectOption('azure');
  if (await save.isEnabled()) throw new Error('Azure needs an address');
  await dlg.getByLabel('Base URL').fill('https://example.openai.azure.com');
  await shot('copilot-azure');
  await dlg.locator('select').first().selectOption({ label: 'Custom OpenAI-compatible' });
  await dlg.getByLabel('Name', { exact: true }).fill('Company gateway');
  await dlg.getByLabel('Base URL').fill(mockUrl);
  await dlg.getByLabel('API key').fill('sk-test');
  await page.getByRole('button', { name: 'Fetch models' }).click();
  await page.getByText('Found 2 models.').waitFor();
  await dlg.locator('textarea').fill('mock-large\nmock-small');
  await dlg.getByLabel('mock-small input price', { exact: true }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await page.getByText(/mock-large replied/).waitFor();
}
async function addBot(role, policy) {
  await page.getByRole('button', { name: 'Add teammate' }).first().click();
  await page.getByRole('button', { name: role }).click();
  if (policy) await page.getByText(policy, { exact: true }).click();
  await page.getByText('Host', { exact: true }).click(); // keep the smoke test independent of Docker
  if (role === 'Reviewer') {
    const model = page.locator('.field', { has: page.getByText('Model', { exact: true }) });
    await model.locator('select').selectOption('Other…', { timeout: 5000 });
    await model.locator('input').pressSequentially('mock-large-2');
    if ((await model.locator('input').inputValue()) !== 'mock-large-2') errors.push('typing a model id stopped at a listed one');
    await model.locator('select').selectOption('mock-small');
    await shot('teammate-profile');
    await page.getByRole('heading', { name: 'Autonomy' }).scrollIntoViewIfNeeded();
    await shot('teammate-autonomy');
  }
  await page.getByRole('button', { name: 'Add teammate' }).last().click();
  await page.getByPlaceholder(/^Message /).waitFor();
}
const send = async (text) => {
  await page.getByPlaceholder(/^Message/).fill(text);
  await page.keyboard.press('Enter');
};

try {
  page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
  // A headless browser shows no notifications, so record what the page asks for.
  await page.addInitScript(() => {
    window.__notes = [];
    let permission = 'default';
    window.Notification = class {
      static get permission() { return permission; }
      static async requestPermission() { return (permission = 'granted'); }
      constructor(title, { body }) { Object.assign(this, { title, body, closed: false }); window.__notes.push(this); }
      close() { this.closed = true; }
    };
  });
  // On Windows, Electron 33 loses typing after a native dialog closes.
  page.on('dialog', (d) => { errors.push(`native dialog: ${d.message()}`); void d.dismiss(); });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/401|Failed to load resource/.test(m.text()) && errors.push(m.text()));

  await page.goto(`${local.url}/#token=${local.token}`);
  await page.getByText('Connect a model').waitFor();
  await shot('onboarding');

  await addProvider();
  await shot('provider');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Company gateway').waitFor();

  // Ada asks first; approve her shell command.
  await addBot('Software engineer');
  await send('run the build');
  await page.getByRole('button', { name: 'Approve' }).waitFor();
  await shot('approval');
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByText(/hello-from-Ada/).first().waitFor();

  await addBot('Reviewer', 'Autonomous');
  const rex = (await (await fetch(`${local.url}/api/bots`, { headers: { authorization: `Bearer ${local.token}` } })).json()).find((b) => b.name === 'Rex');
  if (rex.model !== 'mock-small') errors.push(`Rex was saved with ${rex.model}, not the model picked for it`);
  // Delegation from a DM.
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await send('delegate this to Rex');
  await page.getByText('Ask Rex').waitFor();
  await page.getByText(/Done\. Result:\s*It is 4\./).waitFor();

  // Robot avatars: Randomize changes the robot, keeps the color, and is saved on the runtime.
  const adaBot = async () => (await (await fetch(`${local.url}/api/bots`, { headers: { authorization: `Bearer ${local.token}` } })).json()).find((b) => b.name === 'Ada');
  const adaBefore = await adaBot();
  await page.locator('.chat-head .member').first().click();
  const look = () => page.locator('.page-head .avatar.robot').innerHTML();
  const oldLook = await look();
  for (let i = 0; i < 3 && (await look()) === oldLook; i++) await page.getByRole('button', { name: 'Randomize avatar' }).click();
  if ((await look()) === oldLook) errors.push('Randomize avatar did not change the robot');
  await page.locator('.page').evaluate((el) => el.scrollTo(0, 0));
  await shot('robot-avatars');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Saved.').waitFor();
  const adaAfter = await adaBot();
  if (!adaAfter.avatar || adaAfter.avatar === adaBefore.avatar || adaAfter.color !== adaBefore.color)
    errors.push(`randomize saved ${JSON.stringify({ before: [adaBefore.avatar, adaBefore.color], after: [adaAfter.avatar, adaAfter.color] })}`);
  if ((await page.locator('.side .avatar.robot svg').count()) < 2) errors.push('sidebar teammates are not robots');

  // Group chat with an @mention handoff.
  await page.getByRole('button', { name: 'New group chat' }).click();
  await page.getByLabel('Topic').fill('Q3 launch');
  await page.getByRole('dialog').getByText('Ada').click();
  await page.getByRole('dialog').getByText('Rex').click();
  await page.getByRole('button', { name: 'Create' }).click();
  const composer = page.getByPlaceholder(/^Message the team/);
  await composer.waitFor();
  await composer.click();
  await page.keyboard.type('@r');
  const picker = page.getByRole('listbox', { name: 'Teammates' });
  await picker.getByRole('option', { name: /Rex/ }).waitFor();
  if (await picker.getByRole('option', { name: /Ada/ }).count()) errors.push('mention menu for "@r" lists Ada');
  await shot('mention-menu');
  await page.keyboard.press('Enter');
  await picker.waitFor({ state: 'hidden' });
  if ((await composer.inputValue()) !== '@Rex ') errors.push(`mention insert gave ${JSON.stringify(await composer.inputValue())}`);
  await page.keyboard.type('@');
  await picker.waitFor();
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  await page.keyboard.type('a');
  await picker.getByRole('option', { name: /Ada/ }).waitFor();
  await page.getByRole('heading', { name: 'Q3 launch' }).click();
  await picker.waitFor({ state: 'hidden' });
  await composer.fill('');
  await send('Team, time for a handoff on the launch plan');
  await page.getByText(/looks good/).waitFor();
  await shot('group-chat');

  // Deleting a thread asks in the page, and leaves the message box ready to type in.
  await page.getByRole('button', { name: 'New group chat' }).click();
  await page.getByLabel('Topic').fill('Scratch');
  await page.getByRole('dialog').getByText('Ada').click();
  await page.getByRole('dialog').getByText('Rex').click();
  await page.getByRole('button', { name: 'Create' }).click();
  const scratch = page.getByRole('button', { name: /^Scratch/ });
  const confirming = page.getByRole('dialog', { name: 'Delete “Scratch” and its history?' });
  await page.getByRole('button', { name: 'Delete Scratch' }).click();
  await confirming.waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await confirming.waitFor({ state: 'hidden' });
  if (!(await scratch.count())) errors.push('Escape deleted the thread');
  await page.getByRole('button', { name: 'Delete Scratch' }).click();
  await shot('confirm-delete');
  await confirming.getByRole('button', { name: 'Delete', exact: true }).click();
  await scratch.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await page.getByPlaceholder('Message Ada').waitFor();
  await page.keyboard.type('hello');
  if ((await page.getByPlaceholder('Message Ada').inputValue()) !== 'hello') errors.push('the message box took no typing after a delete');
  await page.getByPlaceholder('Message Ada').fill('');

  // Threads with one teammate: one the user opens, and one the teammate opens when asked.
  await page.getByRole('button', { name: 'New thread', exact: true }).click();
  await page.getByRole('heading', { name: 'New thread' }).waitFor({ timeout: 5000 });
  await send('Plan the offsite');
  await page.getByRole('heading', { name: 'Plan the offsite' }).waitFor();
  await page.getByRole('button', { name: /^Plan the offsite Ada/ }).waitFor();
  // Looks at every change of the page, because the wrong messages may show only for a moment.
  await page.evaluate(() => {
    window.__watch = new MutationObserver(() => {
      if (document.querySelector('.chat-title h1')?.textContent === 'Ada' && document.querySelector('.messages')?.textContent.includes('Plan the offsite')) window.__mixed = true;
    });
    window.__watch.observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await page.getByRole('heading', { name: 'Ada', exact: true }).waitFor();
  await page.locator('.messages').getByText(/hello-from-Ada/).first().waitFor();
  if (await page.evaluate(() => (window.__watch.disconnect(), window.__mixed))) errors.push('the direct message shows what was said in a thread');
  await page.getByRole('button', { name: /^Rex Reviewer/ }).click();
  await page.getByRole('heading', { name: 'Rex', exact: true }).waitFor();
  await send('do ' + JSON.stringify([[['start_thread', { title: 'Draft the budget', task: 'do ["Budget drafted."]' }]], 'It is in its own thread.']));
  await page.getByText('It is in its own thread.', { exact: true }).waitFor();
  await page.locator('.tool').last().getByRole('button', { name: 'Open' }).click();
  await page.getByRole('heading', { name: 'Draft the budget' }).waitFor();
  await page.locator('.msg.bot').getByText('Budget drafted.', { exact: true }).waitFor();
  await send('do ["Added travel costs."]');
  await page.getByText('Added travel costs.', { exact: true }).waitFor();
  await shot('teammate-threads');

  // Another teammate joins that thread, reads what was said, and answers when mentioned.
  await page.getByRole('button', { name: 'Invite' }).click();
  const inviting = page.getByRole('dialog', { name: 'Invite to “Draft the budget”' });
  if (await inviting.getByText('Rex', { exact: true }).count()) errors.push('Invite lists a teammate who is in the thread');
  await inviting.getByText('Ada', { exact: true }).click();
  await shot('invite');
  await inviting.getByRole('button', { name: 'Invite', exact: true }).click();
  await inviting.waitFor({ state: 'hidden' });
  await page.getByText('Budget drafted.', { exact: true }).waitFor();
  await page.getByRole('button', { name: /^Draft the budget 2 teammates/ }).waitFor();
  await send('@Ada do ["Checked the budget."]');
  await page.locator('.msg.bot').filter({ hasText: 'Checked the budget.' }).getByText('Ada', { exact: true }).waitFor();
  await shot('invited');

  // Files: a pasted screenshot, a dropped picture and a picked document, all sent with one message.
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await page.getByRole('button', { name: 'New thread', exact: true }).click();
  await page.getByRole('heading', { name: 'New thread' }).waitFor();
  const attached = page.getByRole('list', { name: 'Attached files' }).getByRole('listitem');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    const g = c.getContext('2d');
    g.fillStyle = '#0ea5e9';
    g.fillRect(0, 0, 320, 180);
    window.__png = await new Promise((r) => c.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': window.__png })]);
  });
  await page.getByPlaceholder('Message Ada').click();
  await page.keyboard.press('Control+V');
  await attached.filter({ hasText: 'Pasted picture' }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByText('I can see 1 image(s).').waitFor();
  if (await page.getByText('Contains outside content').count()) errors.push('a pasted screenshot counts as outside content');
  const dropped = await page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File([window.__png], 'chart.png', { type: 'image/png' }));
    return d;
  });
  await page.locator('.messages').dispatchEvent('dragover', { dataTransfer: dropped });
  await page.locator('.chat.dropping').waitFor();
  await page.locator('.messages').dispatchEvent('drop', { dataTransfer: dropped });
  await attached.filter({ hasText: 'chart.png' }).waitFor();
  const pick = (name, buffer) => page.getByLabel('Attach files').setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
  await pick('notes.txt', Buffer.from('some notes'));
  await pick('wrong.txt', Buffer.from('x'));
  await page.getByRole('button', { name: 'Remove wrong.txt' }).click();
  await pick('huge.zip', Buffer.alloc(26 * 1024 * 1024));
  await page.getByText('huge.zip is too large. A file can have up to 25 MB.').waitFor();
  if ((await attached.count()) !== 2) errors.push(`${await attached.count()} files are attached, not 2`);
  await shot('attached');
  await send('Compare these');
  await page.getByText('I can see 2 image(s).').waitFor();
  await attached.first().waitFor({ state: 'detached' });
  await page.getByRole('link', { name: 'notes.txt' }).waitFor();
  await page.getByText('Contains outside content').waitFor();
  if (!(await page.getByRole('img', { name: 'chart.png' }).evaluate((i) => i.decode().then(() => i.naturalWidth === 320)))) errors.push('the sent picture does not show');
  await page.evaluate(() => navigator.clipboard.writeText('plain words'));
  await page.getByPlaceholder('Message Ada').click();
  await page.keyboard.press('Control+V');
  if ((await page.getByPlaceholder('Message Ada').inputValue()) !== 'plain words') errors.push('text can no longer be pasted');
  await page.getByPlaceholder('Message Ada').fill('');
  await shot('sent-files');

  // Appearance is per device: Agent Desktop theme in light and dark, kept across a reload.
  const expectTheme = async (theme, bg, when) => {
    const got = await page.evaluate(() => [document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor, document.querySelector('.side-nav svg')?.getAttribute('viewBox')]);
    const icons = theme === 'pixel' ? '0 0 16 16' : '0 0 24 24';
    if (got[0] !== theme || got[1] !== bg || got[2] !== icons) errors.push(`${when}: expected ${theme} on ${bg} with ${icons} icons, got ${got.join(' / ')}`);
  };
  const openGroupChat = async () => {
    await page.getByRole('button', { name: /^Q3 launch/ }).click();
    await page.getByText(/looks good/).waitFor();
  };
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByText('Agent Desktop', { exact: true }).click();
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await expectTheme('pixel', 'rgb(246, 245, 239)', 'Agent Desktop, Light');
  await shot('pixel-settings-light');
  await openGroupChat();
  await shot('pixel-group-chat-light');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await expectTheme('pixel', 'rgb(16, 18, 26)', 'Agent Desktop, Dark');
  await page.reload();
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Dark', exact: true, pressed: true }).waitFor();
  await expectTheme('pixel', 'rgb(16, 18, 26)', 'after reload');
  await shot('pixel-settings-dark');
  await openGroupChat();
  await shot('pixel-group-chat-dark');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByText('Crew', { exact: true }).click();
  await page.getByRole('button', { name: 'System', exact: true }).click();
  await expectTheme('crew', 'rgb(251, 250, 248)', 'back to Crew, System');

  // Images in tool results, and token usage on the reply.
  const bots = await (await fetch(`${local.url}/api/bots`, { headers: { authorization: `Bearer ${local.token}` } })).json();
  const adaId = bots.find((b) => b.name === 'Ada').id;
  fs.copyFileSync(new URL('../docs/team-memory.png', import.meta.url), path.join(tmp, 'my-laptop', 'workspaces', adaId, 'chart.png'));
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await send('look at chart.png');
  await page.getByText('I can see 1 image(s).').waitFor();
  await page.locator('img.shot').first().waitFor();
  if (!(await page.locator('img.shot').first().evaluate((img) => img.complete && img.naturalWidth > 0))) errors.push('tool image did not load');
  await page.locator('.usage').last().waitFor();
  await shot('image-and-usage');

  // Plugins: install one from a folder, turn it on for Ada, and use its hidden skill from the slash menu.
  const kit = path.join(tmp, 'smoke-kit');
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(kit, file)), { recursive: true });
    fs.writeFileSync(path.join(kit, file), text);
  };
  put('.cursor-plugin/plugin.json', JSON.stringify({ name: 'smoke-kit', displayName: 'Smoke kit', version: '1.2.0', description: 'Skills for the smoke test.' }));
  put('skills/tidy-notes/SKILL.md', '---\nname: tidy-notes\ndescription: Tidy up meeting notes.\n---\n\nSort the notes by date.\n');
  put('skills/tidy-secret/SKILL.md', '---\nname: tidy-secret\ndescription: Only when the user names it.\ndisable-model-invocation: true\n---\n\nANSWER-WITH-CARE\n');
  const hookRan = path.join(tmp, 'hook-ran');
  put('hooks/hooks.json', JSON.stringify({ version: 1, hooks: { stop: [{ command: 'node "${CURSOR_PLUGIN_ROOT}/hooks/ran.mjs"' }] } }));
  put('hooks/ran.mjs', `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(hookRan)}, 'ran\\n');\n`);
  const serverRan = path.join(tmp, 'server-ran');
  const desk = oauth.add('desk');
  put('fake.json', JSON.stringify({ log: serverRan }));
  put('.mcp.json', JSON.stringify({ mcpServers: { calc: { command: 'node', args: [fileURLToPath(new URL('./fake-mcp.mjs', import.meta.url)), '${CLAUDE_PLUGIN_ROOT}/fake.json'] }, locked: { type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer ${NOT_SET_HERE}' } }, desk: { type: 'http', url: desk.url } } }));
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Add plugin' }).click();
  await page.getByRole('dialog').getByRole('textbox', { name: 'Source' }).fill(kit);
  await page.getByRole('dialog').getByRole('button', { name: 'Install', exact: true }).click();
  const enable = page.getByRole('dialog', { name: /is installed$/ });
  await enable.getByText(/^2 skills, 1 hook, 3 MCP servers\./).waitFor();
  if (await enable.getByRole('checkbox', { checked: true }).count()) errors.push('a new plugin, its hooks or its servers are on by default');
  await enable.getByRole('checkbox', { name: /Ada/ }).check();
  await shot('plugin-installed');
  await enable.getByRole('button', { name: 'Done' }).click();
  await enable.waitFor({ state: 'hidden' });
  await page.locator('.list li', { hasText: kit }).getByText('2 skills').waitFor();
  await page.getByRole('button', { name: 'Edit Ada' }).click({ force: true });
  await page.getByRole('heading', { name: 'Skills and plugins' }).scrollIntoViewIfNeeded();
  await page.getByRole('checkbox', { name: /Skills for the smoke test/, checked: true }).waitFor();
  await shot('plugin-in-profile');

  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  const adaInput = page.getByPlaceholder('Message Ada');
  await adaInput.click();
  await page.keyboard.type('/tidy');
  const skillMenu = page.getByRole('listbox', { name: 'Skills' });
  await skillMenu.getByRole('option', { name: /tidy-notes/, selected: true }).waitFor();
  await page.keyboard.press('ArrowDown');
  await skillMenu.getByRole('option', { name: /tidy-secret/, selected: true }).waitFor();
  await shot('slash-menu');
  await page.keyboard.press('Enter');
  await skillMenu.waitFor({ state: 'hidden' });
  if ((await adaInput.inputValue()) !== '/tidy-secret ') errors.push(`slash menu insert gave ${JSON.stringify(await adaInput.inputValue())}`);
  await page.keyboard.type('please');
  await page.keyboard.press('Enter');
  await page.locator('.msg.user').last().getByText('/tidy-secret please').waitFor();
  await page.locator('.msg.bot').last().getByText(/Hello from Ada/).waitFor();
  if (!mock.requests.some((r) => JSON.stringify(r).includes('ANSWER-WITH-CARE'))) errors.push('the skill named with / did not reach the model');

  // Hooks run only once the user lets them, after seeing their commands.
  await page.locator('.composer-box').getByRole('button', { name: 'Stop' }).waitFor({ state: 'hidden' });
  if (fs.existsSync(hookRan)) errors.push('a hook ran before it was allowed');
  if (fs.existsSync(serverRan)) errors.push('an MCP server ran before it was allowed');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Hooks of Smoke kit: off' }).click();
  await page.locator('.allow').getByText('/hooks/ran.mjs').waitFor();
  await page.getByRole('checkbox', { name: 'Let these hooks run' }).click();
  await page.getByRole('button', { name: 'Hooks of Smoke kit: on' }).waitFor();
  await shot('hooks-on');
  await page.getByRole('button', { name: 'MCP servers of Smoke kit: off' }).click();
  await page.locator('.allow').getByText('http://127.0.0.1:1/mcp, Authorization: Bearer ${NOT_SET_HERE}').waitFor();
  await page.getByRole('checkbox', { name: 'Let these servers run' }).click();
  await page.getByRole('button', { name: 'MCP servers of Smoke kit: on' }).waitFor();
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  const replies = await page.locator('.msg.bot').getByText(/Hello from Ada/).count();
  await send('hello again');
  await page.locator('.msg.bot').getByText(/Hello from Ada/).nth(replies).waitFor();
  for (const end = Date.now() + 10_000; !fs.existsSync(hookRan) && Date.now() < end; ) await page.waitForTimeout(100);
  if (!fs.existsSync(hookRan)) errors.push('an allowed stop hook did not run');
  if (!mock.requests.at(-1).tools.some((t) => t.function.name === 'mcp__calc__add')) errors.push('an allowed MCP server gave the teammate no tool');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByText('MCP server locked: It needs the variable NOT_SET_HERE, which is not set on this runtime.').waitFor();
  await page.getByRole('button', { name: 'MCP servers of Smoke kit: on' }).click();
  await shot('servers-on');

  // Sign in to a server: Crew says where that is, the user does it in a page of its own, and Settings follows by itself.
  await page.getByText(/MCP server desk: It needs you to sign in/).waitFor();
  await page.context().route('https://desk.as.test/**', (route) => {
    const back = new URL(route.request().url()).searchParams.get('redirect_uri');
    return route.fulfill({ contentType: 'text/html', body: `<a href="${back}?${new URLSearchParams(desk.approve(route.request().url()))}">Allow</a>` });
  });
  await page.getByRole('button', { name: 'Sign in to desk' }).click();
  await page.getByText(/You sign in at desk\.as\.test, in your browser\. desk\.mcp\.test then gets/).waitFor();
  await shot('sign-in');
  const [signIn] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Go to desk.as.test' }).click()]);
  await signIn.getByRole('link', { name: 'Allow' }).click();
  await signIn.getByRole('heading', { name: 'You are signed in to desk' }).waitFor();
  await signIn.screenshot({ path: path.join(out, 'signed-in-page.png') });
  await signIn.close();
  await page.getByRole('button', { name: 'Sign out of desk' }).waitFor();
  if (await page.getByText(/MCP server desk:/).count()) errors.push('a server the user signed in to still shows its old error');
  await shot('signed-in');
  await page.getByRole('button', { name: 'Sign out of desk' }).click();
  await page.getByRole('button', { name: 'Sign in to desk' }).waitFor();
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();

  // Team memory.
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await page.locator('.team-memory textarea').fill('- We ship on Fridays.\n- The CTO is Sam.');
  await page.getByRole('button', { name: 'Save team memory' }).click();
  await page.getByText('Saved', { exact: true }).waitFor();
  await shot('team-memory');
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await send('what do you recall?');
  await page.getByText(/We ship on Fridays/).waitFor();

  // Background subagents: a strip while they work and the teammate is idle, then a report. The first waits for approval, the second is stopped.
  const inBackground = (description, steps) =>
    'do ' + JSON.stringify([[['task', { description, prompt: 'do ' + JSON.stringify(steps), run_in_background: true }]], `Started: ${description}.`]);
  const strip = page.locator('.subs');
  const report = (name) => page.locator('.msg.system', { hasText: `Subagent · ${name}` });
  await send(inBackground('count the files', [[['shell', { command: 'echo counted' }]], 'There are 12 files.']));
  await page.getByText('Started: count the files.', { exact: true }).waitFor();
  await strip.getByText('1 subagent working in the background').waitFor();
  if ((await page.getByRole('button', { name: /^Stop/ }).count()) !== 1) errors.push('there is not exactly one Stop button');
  await strip.getByText('may need approval').waitFor();
  await shot('background-subagent');
  await strip.getByRole('button', { name: 'count the files' }).click();
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Parent chat' }).click();
  await report('count the files').getByText('done', { exact: true }).waitFor();
  await strip.waitFor({ state: 'hidden' });
  await report('count the files').getByRole('button', { name: /^Report/ }).click();
  await report('count the files').locator('.tool-body').getByText(/There are 12 files/).waitFor();
  await shot('subagent-report');
  await send(inBackground('wait forever', [{ hang: true }]));
  await strip.getByRole('button', { name: 'wait forever' }).waitFor();
  await strip.getByRole('button', { name: /^Stop/ }).click();
  await report('wait forever').getByText('stopped', { exact: true }).waitFor();
  await strip.waitFor({ state: 'hidden' });

  // Routine.
  await page.getByRole('button', { name: 'Routines' }).click();
  await page.getByRole('button', { name: 'New routine' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill('Morning digest');
  await page.getByRole('dialog').getByLabel('Instructions').fill('Say hello and summarise overnight changes.');
  await page.getByRole('dialog').locator('select').last().selectOption({ label: 'Weekdays at 09:00' });
  await page.getByRole('button', { name: 'Save routine' }).click();
  await page.getByText(/Weekdays at 09:00/).waitFor();
  await shot('routines');
  await page.getByRole('button', { name: 'Run now' }).click();
  await page.getByText(/Hello from Ada/).waitFor();

  // A routine that a teammate saved is marked as its own until the user saves it.
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await send('do ' + JSON.stringify([[['save_routine', { name: 'Weekly tidy', prompt: 'Tidy the workspace.' }]], 'Saved the routine.']));
  await page.getByText('Saved the routine.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Routines' }).click();
  const tidy = page.locator('.list li', { hasText: 'Weekly tidy' });
  await tidy.getByText(/wrote it, not yet saved by you/).waitFor();
  await tidy.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('dialog').getByText(/Ada wrote these instructions/).waitFor();
  await shot('routine-by-teammate');
  await page.getByRole('button', { name: 'Save routine' }).click();
  await tidy.getByText(/wrote it, not yet saved by you/).waitFor({ state: 'hidden' });

  // Thinking shows folded while the answer is still being written, stays apart from it, and can be turned off.
  await addBot('Research analyst', 'Autonomous');
  mock.reasons = () => ({ reasoning: '**Weighing it up**\n\nFirst I read the question.\n<img src=x onerror=alert(1)>' });
  mock.holdAnswer = true;
  await send('hello there');
  const thinking = page.locator('.msg.bot details.thinking');
  await thinking.getByText('Weighing it up', { exact: true }).waitFor();
  if (await thinking.getByText('First I read the question.').isVisible()) errors.push('thinking is not folded at first');
  await thinking.locator('.elapsed', { hasText: /^[2-9]s$/ }).waitFor();
  await shot('thinking-live');
  mock.holdAnswer = false;
  await page.locator('.msg.bot .md').waitFor();
  if (/read the question/.test(await page.locator('.msg.bot .md').textContent())) errors.push('thinking got into the answer');
  await thinking.locator('summary').click();
  await thinking.getByText('First I read the question.').waitFor();
  if (/\*\*/.test(await thinking.textContent())) errors.push('thinking shows its bold marks');
  if (await thinking.locator('img').count()) errors.push('thinking is rendered as HTML');
  await thinking.locator('.elapsed', { hasText: /^[2-9]\.\ds$/ }).waitFor();
  await shot('thinking-open');
  await send('sh: sleep 3');
  const call = page.locator('.tool').last();
  await call.locator('.elapsed', { hasText: /^[12]s$/ }).waitFor();
  await shot('step-running');
  await call.locator('.elapsed', { hasText: /^[3-9]\.\ds$/ }).waitFor();
  await page.locator('.typing').waitFor({ state: 'hidden' });
  await send('do [[["search",{"pattern":"needle","glob":"*.md"}]],[["shell",{"command":"echo hi","run_in_background":true}]],"found it"]');
  await page.getByText('found it', { exact: true }).waitFor();
  await page.locator('.tool', { hasText: 'Search' }).getByText('needle · *.md').waitFor();
  await page.locator('.tool', { hasText: 'Shell in background' }).waitFor();
  await shot('coding-tools');
  delete mock.reasons;
  mock.holdAnswer = true;
  await send('hello again');
  await page.locator('.typing .elapsed', { hasText: /^[1-9]s$/ }).waitFor();
  await shot('waiting');
  mock.holdAnswer = false;
  await page.locator('.typing').waitFor({ state: 'hidden' });
  // A message sent while a teammate works says whether it was read. "Read now" is offered while the model thinks, not while a command runs.
  const written = await page.locator('.msg.bot').count();
  const added = page.locator('.msg.user').last();
  await send('do [[["shell",{"command":"sleep 2"}]]]');
  await page.locator('.tool').last().getByText('running…').waitFor();
  await page.getByPlaceholder(/^Message .+ read at the next step$/).waitFor();
  await send('do [{"hang":true}]');
  await added.getByText(/^Not read yet · .+ reads it at the next step$/).waitFor();
  if (await added.getByRole('button').count()) errors.push('"Read now" is offered while a command runs');
  await added.getByText(/^Read by .+ during the reply above$/).waitFor();
  await send('do ["Got both."]');
  await added.getByText(/^Not read yet/).waitFor();
  await shot('waiting-message');
  await added.getByRole('button', { name: 'Read now' }).click();
  await added.getByText(/^Read by .+ during the reply above$/).waitFor();
  await page.getByText('Got both.', { exact: true }).waitFor();
  await page.locator('.typing').waitFor({ state: 'hidden' });
  if ((await page.locator('.msg.bot').count()) !== written + 1) errors.push('messages sent during a reply led to another one');
  if (await added.getByText('Read now').count()) errors.push('"Read now" is still offered after the message was read');
  await shot('read-message');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Show thinking').click();
  await page.getByRole('checkbox', { name: 'Show thinking' }).and(page.locator(':not(:checked)')).waitFor();
  await page.getByRole('heading', { name: 'Thinking' }).scrollIntoViewIfNeeded();
  await shot('thinking-setting');
  await page.getByLabel('Show thinking').click();
  await page.getByRole('checkbox', { name: 'Show thinking' }).and(page.locator(':checked')).waitFor();
  await page.getByRole('button', { name: 'Team', exact: true }).click();

  // History retention.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Keep run history for N months').fill('6');
  await page.getByRole('button', { name: 'Save history retention' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByText('Saved.', { exact: true }).waitFor();
  await page.getByRole('heading', { name: 'History' }).scrollIntoViewIfNeeded();
  await shot('history-retention-setting');
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByText(/monthly files in the runtime's data folder, for 6 months/).waitFor();
  await page.getByRole('button', { name: 'Settings changes' }).click();
  await page.locator('.fields code', { hasText: 'historyMonths' }).first().waitFor();
  await shot('history-retention-log');
  // Switching filters never draws the entries of one as the other, also when a reply comes late.
  const runsShown = () => page.getByRole('columnheader', { name: 'Outcome' }).waitFor({ timeout: 5000 });
  const seg = (name) => page.locator('.seg').getByRole('button', { name }).click();
  await seg('Runs');
  await runsShown();
  let release;
  const held = new Promise((r) => (release = r));
  await page.route(/\/api\/history\?type=change/, async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  const late = page.waitForResponse(/\/api\/history\?type=change/);
  await seg('Settings changes');
  await seg('Runs');
  await runsShown();
  release();
  await (await late).finished();
  await page.waitForTimeout(100);
  await runsShown();
  await page.unroute(/\/api\/history\?type=change/);
  await page.getByRole('button', { name: 'Team', exact: true }).click();

  // "Ask when unsure": the AI check says why the user has to look, and leaves a trace when it approves.
  mock.review = { text: 'ASK\nThe note goes somewhere you did not mention.' };
  await addBot('Ops assistant', 'Ask when unsure');
  await send('write a note');
  await page.getByText('The AI check wants you to look at this: The note goes somewhere you did not mention.').waitFor();
  const choices = await page.locator('.approve button').allTextContents();
  if (choices.join() !== 'Approve,Deny') errors.push(`after the AI check the user can choose ${choices.join()}`);
  await shot('ai-check-asks');
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByText(/Done\. Result:/).waitFor();
  mock.review = { gate: 'checked', text: 'APPROVE\nYou asked for this note.' };
  await send('write it again');
  await page.locator('.tool').last().getByText('checking…').waitFor();
  await shot('ai-check-runs');
  mock.gates.add('checked');
  await page.getByText(/Done\. Result:/).nth(1).waitFor();
  await page.locator('.tool-head').last().click();
  await page.getByText('Approved by the AI check: You asked for this note.').waitFor();
  await shot('ai-check-approved');
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByText('1 checked by AI').first().waitFor();
  await shot('ai-check-history');
  await page.getByRole('button', { name: 'Team', exact: true }).click();

  // Connect the "remote VM", switch to it, set it up, and copy a teammate across.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Connect remote' }).click();
  await page.getByLabel(/Runtime URL/).fill(`${remote.url}/#token=${remote.token}`);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.locator('.list').getByText('build-vm').waitFor();
  await page.locator('.rt-current').click();
  await shot('runtime-switcher');
  await page.locator('.rt-menu').getByText('build-vm').click();
  await page.getByText('Your team on build-vm').waitFor();
  await addProvider();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('.rt-current').click();
  await page.locator('.rt-menu').getByText('my-laptop').click();
  await page.getByRole('button', { name: 'Edit Ada' }).click({ force: true });
  await page.locator('select.btn').selectOption({ label: 'build-vm' });
  await page.getByText(/Copied to build-vm/).waitFor();
  await page.locator('.rt-current').click();
  await page.locator('.rt-menu').getByText('build-vm').click();
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  await send('run the build');
  await page.getByText(/hello-from-Ada/).first().waitFor(); // copied bots are autonomous: no approval on the VM
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await shot('remote-team');

  // A teammate on the runtime that isn't on screen waits for approval: a notification leads there, and goes once answered.
  const notes = () => page.evaluate(() => window.__notes.map(({ title, body, closed }) => ({ title, body, closed })));
  const localApi = (method, p, body, token = local.token) => fetch(local.url + p, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then((r) => r.json());
  const chat = await localApi('POST', '/api/threads', { members: [adaId] });
  const askAda = () => localApi('POST', `/api/threads/${chat.id}/messages`, { text: 'run the build' });
  const noteCount = (n) => page.waitForFunction((n) => window.__notes.length === n, n);
  await page.getByRole('button', { name: 'Settings' }).click();
  const alerts = page.getByLabel('Notify me when a teammate needs my approval');
  if (await alerts.isChecked()) errors.push('notifications are on before the browser allowed them');
  await alerts.click();
  await page.waitForFunction(() => Notification.permission === 'granted');
  if (!(await alerts.isChecked())) errors.push('notifications did not turn on');
  await page.getByRole('heading', { name: 'Notifications' }).scrollIntoViewIfNeeded();
  await shot('notifications-setting');
  await askAda();
  await noteCount(1);
  const [note] = await notes();
  if (note.title !== 'Ada needs your approval' || note.body !== 'Wants to use shell · my-laptop') errors.push(`notification says ${JSON.stringify(note)}`);
  await page.evaluate(() => window.__notes[0].onclick());
  await page.locator('.rt-current').getByText('my-laptop').waitFor();
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Approve' }).waitFor({ state: 'hidden' });
  // In the open conversation the buttons are enough. Elsewhere in the app they are not, and an answer from another device counts.
  await askAda();
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Approve' }).waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await askAda();
  await noteCount(2);
  if ((await notes())[1].closed) errors.push('the notification closed before the answer');
  const { approvals } = await localApi('GET', '/api/status');
  await localApi('POST', `/api/approvals/${approvals[0].id}`, { decision: 'deny' });
  await page.waitForFunction(() => window.__notes[1].closed);
  await page.getByRole('button', { name: 'Settings' }).click();
  await alerts.click();
  await askAda();
  await page.locator('.side').getByText('Needs your approval').waitFor();
  if ((await notes()).length !== 2) errors.push('a notification came although they are turned off');
  await localApi('POST', `/api/approvals/${(await localApi('GET', '/api/status')).approvals[0].id}`, { decision: 'deny' });
  await page.locator('.rt-current').click();
  await page.locator('.rt-menu').getByText('build-vm').click();

  // Reload: the remote connection is remembered by the home runtime, not the browser.
  await page.reload();
  await page.getByText('Your team on build-vm').waitFor();

  // Token rotation: the remote VM first (its new token is saved in the home runtime's connection), then home.
  const status = async (url, t) => (await fetch(`${url}/api/bots`, { headers: { authorization: `Bearer ${t}` } })).status;
  const rotate = async (where) => {
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Rotate access token' }).click();
    await page.getByRole('dialog').getByText(/will need the new token/).waitFor();
    await shot(`rotate-${where}-confirm`);
    await page.getByRole('button', { name: 'Rotate token' }).click();
    const box = page.getByRole('textbox', { name: 'New access token' });
    await box.waitFor();
    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await page.getByRole('button', { name: 'Copied', exact: true }).waitFor();
    await shot(`rotate-${where}-new-token`);
    const t = await box.inputValue();
    if ((await page.evaluate(() => navigator.clipboard.readText())) !== t) errors.push(`${where}: Copy did not put the new token on the clipboard`);
    await page.getByRole('button', { name: 'Done' }).click();
    return t;
  };
  const teamLoads = async (name, when) => {
    await page.getByRole('button', { name: 'Team', exact: true }).click();
    await page.getByText(`Your team on ${name}`).waitFor();
    await page.locator('.card').getByText('Ada', { exact: true }).waitFor().catch(() => errors.push(`${when}: teammates did not load`));
  };
  const vmToken = await rotate('remote');
  if ((await status(remote.url, remote.token)) !== 401) errors.push('the old remote token still works');
  const saved = (await (await fetch(`${local.url}/api/config`, { headers: { authorization: `Bearer ${local.token}` } })).json()).connections;
  if (saved.find((c) => c.url === remote.url)?.token !== vmToken) errors.push('the new remote token was not saved in the home runtime');
  await teamLoads('build-vm', 'after rotating the remote');
  await page.reload();
  await teamLoads('build-vm', 'reload after rotating the remote');

  await page.locator('.rt-current').click();
  await page.locator('.rt-menu').getByText('my-laptop').click();
  const homeToken = await rotate('home');
  if ((await status(local.url, local.token)) !== 401) errors.push('the old home token still works');
  if ((await status(local.url, homeToken)) !== 200) errors.push('the new home token does not work');
  await teamLoads('my-laptop', 'after rotating home');
  const kept = await page.evaluate(() => [localStorage.getItem('crew.token'), location.hash]);
  if (kept[0] !== homeToken || /token=/.test(kept[1])) errors.push(`after rotating home: stored ${JSON.stringify(kept)}`);
  await page.reload();
  await teamLoads('my-laptop', 'reload after rotating home');
  await page.getByRole('button', { name: 'History' }).click();
  await page.getByRole('button', { name: 'Settings changes' }).click();
  await page.getByText('token.rotate').first().waitFor();

  // The runtime restarts under an open window, which finds it again and shows the run going on.
  // What happens in a conversation while its messages are still loading must show too, so they come late here.
  const messagesUrl = /\/api\/threads\/\w+\/messages$/;
  await page.route(messagesUrl, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    for (const end = Date.now() + 10000; Date.now() < end && !(await localApi('GET', '/api/status', undefined, homeToken)).approvals.length; ) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200)); // the window has had its events by now
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await page.locator('.card').filter({ hasText: 'Ada' }).getByRole('button', { name: 'Message', exact: true }).click();
  await send('do [[["write_file",{"path":"before.txt","content":"x"}]],{"gate":"restarted","text":"Picked up where I was."}]');
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.unroute(messagesUrl);
  await page.locator('.msg.bot .tool.done').getByText('before.txt').waitFor();
  await page.waitForTimeout(400); // the next step has begun
  const gone = new Promise((r) => local.child.on('exit', r));
  local.child.disconnect();
  await gone;
  await page.getByText(/Can't reach/).waitFor();
  await startRuntime('my-laptop', local.port);
  await page.getByText('Continued after a restart').waitFor();
  mock.gates.add('restarted');
  await page.getByText('Picked up where I was.', { exact: true }).waitFor();
  if ((await page.getByText('Continued after a restart').count()) !== 1) errors.push('the restart is not shown once');
  if (await page.getByText(/Can't reach/).count()) errors.push('the window still says the runtime is gone');
  await shot('continued-after-restart');

  // A to-do list shows as one, and only the latest stays open.
  await page.getByRole('button', { name: /^Ada Software engineer/ }).click();
  const todo = (...states) => [['todo', { todos: states.map((status, i) => ({ content: ['Read the report', 'Draft the summary', 'Check the numbers'][i], status })) }]];
  await send('do ' + JSON.stringify([todo('in_progress', 'pending', 'pending'), todo('completed', 'in_progress', 'pending'), 'One down.']));
  await page.getByText('One down.', { exact: true }).waitFor();
  await page.getByText('1 of 3 done · Draft the summary').waitFor();
  const shown = await page.locator('.todos').last().locator('li').evaluateAll((all) => all.map((li) => `${li.querySelector('.todo-box').getAttribute('aria-label')}: ${li.textContent}`));
  if ((await page.locator('.todos').count()) !== 1 || shown.join('; ') !== 'Done: Read the report; Doing: Draft the summary; To do: Check the numbers') errors.push(`to-do lists shown: ${await page.locator('.todos').count()}, the last with ${shown.join('; ')}`);
  await shot('todo-list');

  // Web search with one's own server, and a Copilot teammate's choice of tools.
  const search = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [{ title: 'A found page', url: 'https://example.com/a', content: 'x' }] })));
  await new Promise((r) => search.listen(0, '127.0.0.1', r));
  await page.reload();
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Search with').selectOption('tavily');
  if (!(await page.getByRole('button', { name: 'Save web search' }).isEnabled())) errors.push('Tavily needs no key');
  await page.getByLabel('Search with').scrollIntoViewIfNeeded();
  await shot('web-search-tavily');
  await page.getByLabel('Search with').selectOption('searxng');
  await page.getByLabel('Server address').fill(`http://127.0.0.1:${search.address().port}`);
  await page.getByRole('button', { name: 'Test search' }).click();
  await page.getByText('Works. First result: A found page').waitFor();
  await page.getByRole('button', { name: 'Save web search' }).click();
  await page.getByText('Saved. Teammates with “Web” on can search').waitFor();
  await page.getByLabel('Search with').scrollIntoViewIfNeeded();
  await shot('web-search');
  search.close();
  const ask = (method, p, body) => localApi(method, p, body, homeToken);
  const { providers } = await ask('GET', '/api/config');
  await ask('PUT', '/api/config', { providers: [...providers, { id: 'cop', name: 'Copilot', kind: 'copilot', models: ['gpt-5.5'] }] });
  await ask('POST', '/api/bots', { name: 'Cody', role: 'Coder', providerId: 'cop', model: 'gpt-5.5', isolation: 'host', policy: 'ask' });
  await page.reload();
  const toolset = async () => (await ask('GET', '/api/bots')).find((b) => b.name === 'Cody').toolset;
  await page.getByRole('button', { name: 'Edit Cody' }).click({ force: true });
  await page.getByText("Copilot's tools", { exact: true }).click();
  await page.getByText("Copilot's tools", { exact: true }).scrollIntoViewIfNeeded();
  await shot('copilot-tools');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Saved.').waitFor();
  if ((await toolset()) !== 'copilot') errors.push("Copilot's tools were not saved");
  await page.getByText("Crew's tools", { exact: true }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  for (const end = Date.now() + 5000; (await toolset()) && Date.now() < end; ) await page.waitForTimeout(50);
  if (await toolset()) errors.push("going back to Crew's tools was not saved");

  // Projects: one made in a profile, one with a teammate that is not saved yet, and what Settings shows of them.
  await page.getByText('Saved.').waitFor(); // the save above
  const at = (name) => path.join(fs.realpathSync(tmp), name);
  const identity = ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.com'];
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...identity, ...args], { encoding: 'utf8' });
  for (const name of ['shop', 'notes']) fs.mkdirSync(at(name)), fs.writeFileSync(path.join(at(name), 'a.txt'), 'a');
  git(at('shop'), 'init', '-qb', 'main'), git(at('shop'), 'add', '.'), git(at('shop'), 'commit', '-qm', 'one');
  const projects = async () => (await ask('GET', '/api/projects')).projects;
  const botNamed = async (name) => (await ask('GET', '/api/bots')).find((b) => b.name === name);
  await page.getByRole('button', { name: 'Add project' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByRole('textbox', { name: /^Folder/ }).fill(at('nowhere'));
  await dlg.getByRole('button', { name: 'Add project' }).click();
  await dlg.getByRole('alert').getByText(/nowhere" was not found/).waitFor();
  await dlg.getByRole('textbox', { name: /^Folder/ }).fill(at('shop'));
  await dlg.getByRole('textbox', { name: /^Name/ }).fill('Web shop');
  if (!(await dlg.getByRole('checkbox', { name: /^Cody/ }).isChecked())) errors.push('the teammate of the profile is not ticked for its new project');
  await dlg.getByRole('button', { name: 'Add project' }).click();
  await dlg.waitFor({ state: 'hidden' });
  await page.getByRole('checkbox', { name: /^Web shop/, checked: true }).waitFor();
  const [shop] = await projects();
  if (!shop.worktrees || (await botNamed('Cody')).projects?.[0] !== shop.id) errors.push('the project was not saved with its teammate and worktrees');
  await page.getByRole('checkbox', { name: /^Web shop/ }).uncheck();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Saved.').waitFor();
  if ((await botNamed('Cody')).projects.length) errors.push('taking the project from the teammate was not saved');

  await page.getByRole('button', { name: 'Add teammate' }).first().click();
  await page.getByLabel(/^Name/).fill('Mo');
  await page.getByRole('checkbox', { name: /^Web shop/ }).check();
  await page.getByRole('button', { name: 'Add project' }).click();
  await dlg.getByRole('textbox', { name: /^Folder/ }).fill(at('notes'));
  if (!(await dlg.getByRole('checkbox', { name: 'Mo' }).isChecked())) errors.push('a teammate that is not saved yet is not ticked for its new project');
  await shot('project-new');
  await dlg.getByRole('button', { name: 'Add project' }).click();
  await dlg.waitFor({ state: 'hidden' });
  await page.getByRole('checkbox', { name: /^notes/, checked: true }).waitFor();
  await page.getByRole('heading', { name: 'Projects' }).scrollIntoViewIfNeeded();
  await shot('projects-in-profile');
  await page.getByText('Host', { exact: true }).click();
  await page.getByText('Autonomous', { exact: true }).click();
  await page.getByRole('button', { name: 'Add teammate' }).last().click();
  await page.getByPlaceholder('Message Mo').waitFor();
  const mo = await botNamed('Mo');
  const plain = (await projects()).find((p) => p.name === 'notes');
  if (plain.worktrees || JSON.stringify(mo.projects) !== JSON.stringify([shop.id, plain.id])) errors.push('the new teammate was not saved with both projects');

  const tree = path.join(fs.realpathSync(tmp), 'my-laptop', 'worktrees', shop.id, mo.id);
  const thread = await ask('POST', '/api/threads', { members: [mo.id] });
  const commit = `git -C "${tree}" ${identity.join(' ')} commit -qam mine`;
  await ask('POST', `/api/threads/${thread.id}/messages`, { text: `do ${JSON.stringify([[['write_file', { path: path.join(tree, 'a.txt'), content: 'b' }]], [['shell', { command: commit }]], [['write_file', { path: path.join(tree, 'b.txt'), content: 'b' }]], 'ok'])}` });
  await page.getByRole('button', { name: 'Settings' }).click();
  const row = page.locator('.list li', { hasText: at('shop') });
  await row.getByText('Mo: crew/mo · 1 commit to merge · 1 file not committed').waitFor();
  await page.getByRole('button', { name: 'Edit project Web shop' }).click();
  await shot('project-edit');
  await dlg.getByRole('checkbox', { name: /^Every teammate/ }).check();
  await dlg.getByRole('button', { name: 'Save project' }).click();
  await row.getByText('Every teammate · each in its own copy').waitFor();
  await page.getByRole('button', { name: 'Edit project notes' }).click();
  if (await dlg.getByRole('radio', { name: /git worktree/ }).isEnabled()) errors.push('worktrees are offered for a folder without git');
  await dlg.getByText(/Not possible here: It is not the top folder of a git repository/).waitFor();
  await dlg.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Edit project Web shop' }).scrollIntoViewIfNeeded();
  await shot('projects');
  await page.getByRole('button', { name: 'Edit Mo' }).click({ force: true });
  if (await page.getByRole('checkbox', { name: /^Web shop/, checked: true }).isEnabled()) errors.push('a project of every teammate can be taken from one');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Remove project Web shop' }).click();
  await page.getByText(/itself is not touched/).waitFor();
  await shot('project-remove');
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await page.getByText('Copies kept on disk').waitFor();
  await page.getByText(tree).scrollIntoViewIfNeeded();
  await shot('projects-kept');
  if (!fs.existsSync(path.join(tree, 'b.txt')) || !fs.existsSync(path.join(at('shop'), 'a.txt'))) errors.push('removing a project deleted files');

  // Phone width must not scroll sideways.
  await page.setViewportSize({ width: 390, height: 800 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  if (overflow > 0) errors.push(`Horizontal overflow at 390px: ${overflow}px`);

  if (errors.length) throw new Error('Browser errors:\n' + errors.join('\n'));
  console.log(`UI smoke test passed. Screenshots: ${out}`);
} catch (e) {
  await shot('FAILED').catch(() => {});
  console.error(e.message, `\nScreenshots: ${out}`);
  process.exitCode = 1;
} finally {
  await browser.close();
  kids.forEach((k) => k.kill());
  oauth.close();
  mock.close();
}
