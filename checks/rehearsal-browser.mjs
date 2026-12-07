// End-to-end check for the two-word rehearsal desk, using the same raw CDP
// wiring as browser.mjs so the check needs no third-party packages. Point
// CHROMIUM_BIN at a Chromium/Chrome binary; on a stripped image you can also
// set LD_LIBRARY_PATH to a directory holding its shared libraries.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function until(predicate, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await delay(70);
  }
  throw new Error('Timed out: ' + description);
}

async function connect(child) {
  let info = '';
  let failure;
  child.stderr.on('data', chunk => { info += chunk; });
  child.once('error', error => { failure = error; });
  await until(() => {
    if (failure) throw failure;
    return info.includes('DevTools listening on ws://127.0.0.1:');
  }, 'local browser started');
  const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(info)[1];
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const socket = new WebSocket(tabs.find(item => item.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let sequence = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const result = JSON.parse(event.data);
    if (pending.has(result.id)) pending.get(result.id)(result);
  });
  async function send(method, params = {}) {
    const id = ++sequence;
    let timer;
    const reply = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Browser request timed out: ' + method)), 8_000);
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  return {
    close: () => socket.close(), send,
    async enableRuntime() {
      await send('Runtime.enable');
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (message.method === 'Runtime.exceptionThrown') {
          const details = message.params.exceptionDetails;
          console.log('BROWSER EXCEPTION:', details.exception?.description ?? details.text);
        }
        if (message.method === 'Runtime.consoleAPICalled' &&
            message.params.type === 'error') {
          console.log('BROWSER CONSOLE:',
            message.params.args.map(arg => arg.value ?? arg.description).join(' '));
        }
      });
    },
    async evaluate(action) {
      const outcome = await send('Runtime.evaluate', {
        expression: '(' + action.toString() + ')()', returnByValue: true, awaitPromise: true,
      });
      if (outcome.exceptionDetails) {
        throw new Error(outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text);
      }
      return outcome.result.value;
    },
  };
}

const directory = await mkdtemp(join(tmpdir(), 'stagevocab-rehearsal-'));
const windows = process.platform === 'win32';
const server = spawn(windows ? 'py' : 'python', [
  ...(windows ? ['-3.12'] : []), '-B', '-u', '-m', 'stagevocab.web', '--port', '0',
  '--db', join(directory, 'workshop.sqlite'),
], { stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '', logs = '';
server.stdout.on('data', buffer => { stdout += buffer; });
server.stderr.on('data', buffer => { logs += buffer; });
const serverClosed = new Promise(resolve => server.once('close', resolve));
let browser, browserClosed, page;
try {
  await until(() => /StageVocab http:\/\/127\.0\.0\.1:\d+/.test(stdout), 'StageVocab HTTP service');
  const address = stdout.trim().split(' ').at(-1);
  browser = spawn(process.env.CHROMIUM_BIN ?? 'chromium', [
    '--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--window-size=1360,990', '--user-data-dir=' + join(directory, 'profile'), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  browserClosed = new Promise(resolve => browser.once('close', resolve));
  page = await connect(browser);
  await page.enableRuntime();
  await page.send('Page.navigate', { url: address });
  await until(() => page.evaluate(() => !!document.querySelector('#rehearsal-open')), 'studio shell');

  // Load the two-word rehearsal take and read the two suggested ranges.
  await until(async () => {
    await page.evaluate(() => document.querySelector('#rehearsal-open').click());
    await delay(60);
    return page.evaluate(() => document.querySelector('#rehearsal-desk')?.open === true);
  }, 'rehearsal dialog opens');
  await until(async () => page.evaluate(() =>
    document.querySelectorAll('#rehearsal-desk select option').length === 4),
    'rehearsal catalog (' +
    await page.evaluate(() => document.querySelectorAll('#rehearsal-desk select option').length) +
    ' options)');
  await page.evaluate(() => {
    const picker = document.querySelector('#rehearsal-desk select');
    picker.value = 'duo-wing-gather';
    [...document.querySelectorAll('#rehearsal-desk button')]
      .find(item => item.textContent.trim() === '载入连排试片').click();
  });
  await until(() => page.evaluate(() =>
    document.querySelectorAll('#rehearsal-desk .rehearsal-entry').length === 2), 'two entry cards');
  const suggested = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#rehearsal-desk .rehearsal-entry')];
    const numbers = [...document.querySelectorAll('#rehearsal-desk input[type=number]')].map(i => i.value);
    return {
      words: cards.map(card => card.querySelector('select').value),
      numbers,
      gap: document.querySelector('#rehearsal-desk').textContent.includes('放松动作'),
    };
  });
  assert.deepEqual(suggested.words, ['wing', 'gather']);
  assert.deepEqual(suggested.numbers, ['1', '19', '27', '45']);
  assert.ok(suggested.gap);

  // Overlap the two ranges: the conflict must name the shared frames and block confirm.
  await page.evaluate(() => {
    const inputs = document.querySelectorAll('#rehearsal-desk input[type=number]');
    const set = (input, value) => { input.value = value; input.dispatchEvent(new Event('change', { bubbles: true })); };
    set(inputs[1], '30');   // first segment stop
    set(inputs[2], '28');   // second segment start -> shared 1-based frames 28-30
  });
  await until(() => page.evaluate(() => {
    const banner = document.querySelector('#rehearsal-desk .conflict-banner');
    return banner && !banner.hidden && banner.textContent.includes('28') && banner.textContent.includes('30');
  }), 'conflict banner names shared frames');
  assert.equal(await page.evaluate(() =>
    [...document.querySelectorAll('#rehearsal-desk button')]
      .find(item => item.textContent.trim() === '确认两个词段').disabled), true);

  // Resolve the conflict, keep the edited second start frame, and confirm.
  await page.evaluate(() => {
    const inputs = document.querySelectorAll('#rehearsal-desk input[type=number]');
    inputs[1].value = '19';
    inputs[1].dispatchEvent(new Event('change', { bubbles: true }));
  });
  await until(() => page.evaluate(() =>
    document.querySelector('#rehearsal-desk .conflict-banner').hidden), 'conflict cleared');
  await page.evaluate(() => {
    [...document.querySelectorAll('#rehearsal-desk button')]
      .find(item => item.textContent.trim() === '确认两个词段').click();
  });
  await until(() => page.evaluate(() =>
    document.querySelector('#rehearsal-desk p[role=status]').textContent.includes('已确认连排词段')),
    'confirmation saved');
  await page.evaluate(() => {
    [...document.querySelectorAll('#rehearsal-desk button')]
      .find(item => item.textContent.trim() === '关闭连排工作台').click();
  });
  await until(() => page.evaluate(() =>
    document.querySelector('#rehearsal-reviews').textContent.includes('连排确认 #1')),
    'confirmation listed on the desk');
  const card = await page.evaluate(() =>
    document.querySelector('#rehearsal-reviews article').textContent);
  assert.ok(card.includes('帧 1–19') && card.includes('帧 28–45'));

  // Generate the exercise and grade strictly in confirmation order.
  await page.evaluate(() => {
    [...document.querySelectorAll('#rehearsal-reviews article button')]
      .find(item => item.textContent.includes('生成并打开练习')).click();
  });
  await until(() => page.evaluate(() => !document.querySelector('#student').hidden), 'practice view');
  await until(() => page.evaluate(() =>
    document.querySelectorAll('.rehearsal-item').length === 2), 'two exercise items');
  // The second item is locked: it shows its play button but no answer choices yet.
  await until(async () => (await page.evaluate(() =>
    document.querySelectorAll('.rehearsal-item')[1].querySelectorAll(':scope > .actions > button').length)) === 0,
    'second item starts locked (buttons=' +
    await page.evaluate(() =>
      document.querySelectorAll('.rehearsal-item')[1].querySelectorAll(':scope > .actions > button').length) + ')');
  await until(async () => (await page.evaluate(() =>
    document.querySelectorAll('.rehearsal-item')[1].querySelector('p').textContent)).includes('解锁'),
    'second item shows the unlock note');
  // The first item already exposes its three word choices.
  assert.equal(await page.evaluate(() =>
    document.querySelectorAll('.rehearsal-item')[0].querySelectorAll(':scope > .actions > button').length), 3);

  // Restricted playback starts on the edited segment's own first frame.
  await page.evaluate(() => {
    [...document.querySelectorAll('.rehearsal-item')[1].querySelectorAll('button')]
      .find(item => item.textContent.includes('只播放这一段')).click();
  });
  await until(() => page.evaluate(() =>
    document.querySelector('#student-player output').textContent.startsWith('28/')),
    'restricted playback starts on frame 28');

  // Wrong first answer; then the second item unlocks and the correct answer finishes.
  await page.evaluate(() => {
    [...document.querySelectorAll('.rehearsal-item')[0].querySelectorAll(':scope > .actions > button')]
      .find(item => item.textContent.trim() === '留籽').click();
  });
  await until(() => page.evaluate(() =>
    document.querySelector('#feedback').textContent.includes('再观察一次')), 'wrong answer contrast');
  await until(() => page.evaluate(() =>
    document.querySelectorAll('.rehearsal-item')[1].querySelectorAll(':scope > .actions > button').length >= 3),
    'second item unlocked after first answer');
  await page.evaluate(() => {
    [...document.querySelectorAll('.rehearsal-item')[1].querySelectorAll(':scope > .actions > button')]
      .find(item => item.textContent.trim() === '合光').click();
  });
  await until(() => page.evaluate(() =>
    document.querySelector('#feedback').textContent.includes('连排练习完成')), 'ordered completion');

  console.log('Edge passed: two-word suggestion with relaxation gap, editable ranges and meanings, ' +
    'shared-frame conflict, confirmation order, segment-restricted playback and sequential grading.');
} catch (error) {
  const view = page ? await page.evaluate(() => (document.querySelector('dialog[open]') || document.body).innerText.slice(-650)).catch(() => '') : '';
  throw new Error(error.message + '\n' + view + '\n' + logs.slice(-1700), { cause: error });
} finally {
  page?.close();
  browser?.kill();
  server.kill();
  await Promise.all([serverClosed, browserClosed]);
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
}
