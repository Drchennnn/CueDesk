'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createInterviewLibrary } = require('../cuedesk/v2/library.cjs');
const { parseAnswer } = require('../cuedesk/v2/evidence.cjs');
const { fallbackMessages } = require('../cuedesk/v2/material-status.cjs');
const { createWorkbenchPrefs } = require('../cuedesk/tools/workbench-prefs.cjs');
const { createWorkbenchWindow } = require('../cuedesk/tools/workbench-window.cjs');

function tmpDir(t, prefix = 'mc-20261129-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeWin(initial = { x: 120, y: 80, width: 1120, height: 740 }) {
  const win = new EventEmitter();
  let bounds = { ...initial };
  let focusable = true;
  let focused = false;
  let visible = true;
  let alwaysOnTop = false;
  let skipTaskbar = false;
  let contentProtection = false;
  const skipTaskbarCalls = [];
  const focusableCalls = [];
  win.isDestroyed = () => false;
  win.isMinimized = () => false;
  win.isMaximized = () => false;
  win.isVisible = () => visible;
  win.show = () => { visible = true; win.emit('show'); };
  win.showInactive = () => { visible = true; win.emit('show'); };
  win.hide = () => { visible = false; win.emit('hide'); };
  win.focus = () => { if (focusable) focused = true; };
  win.blur = () => { focused = false; win.emit('blur'); };
  win.isFocused = () => focused;
  win.setFocusable = (v) => { focusable = !!v; focusableCalls.push(focusable); if (!focusable) focused = false; };
  win.isFocusable = () => focusable;
  win.setSkipTaskbar = (v) => { skipTaskbar = !!v; skipTaskbarCalls.push(skipTaskbar); };
  win.isSkipTaskbar = () => skipTaskbar;
  win.setAlwaysOnTop = (v) => { alwaysOnTop = !!v; };
  win.isAlwaysOnTop = () => alwaysOnTop;
  win.setContentProtection = (v) => { contentProtection = !!v; };
  win.getContentProtection = () => contentProtection;
  win.setIgnoreMouseEvents = () => {};
  win.setMinimumSize = () => {};
  win.getBounds = () => ({ ...bounds });
  win.getContentBounds = () => ({ ...bounds });
  win.getNormalBounds = () => ({ ...bounds });
  win.setBounds = (b) => { bounds = { ...bounds, ...b }; };
  win.getNativeWindowHandle = () => Buffer.alloc(8, 1);
  win.webContents = { send: () => {}, isDestroyed: () => false, getZoomFactor: () => 1 };
  win._calls = { skipTaskbarCalls, focusableCalls };
  return win;
}

function fakeScreen() {
  const d = { id: 101, label: 'Main Display', workArea: { x: 0, y: 0, width: 1920, height: 1040 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
  return {
    getPrimaryDisplay: () => d,
    getAllDisplays: () => [d],
    getDisplayMatching: () => d,
    getCursorScreenPoint: () => ({ x: 200, y: 200 })
  };
}

test('Issue C: P&G 8 behavioral questions with 0 personal hits produce suggestionOnly + non-empty STAR oral fallback', async (t) => {
  const dir = tmpDir(t, 'mc-lib-c-');
  const root = path.join(dir, 'docs');
  fs.mkdirSync(path.join(root, '个人简历'), { recursive: true });
  fs.writeFileSync(path.join(root, '个人简历', '简历.md'), '# 个人简历\n候选人熟练使用 Python、FastAPI 与 PostgreSQL 数据库，曾完成缓存与接口性能优化。', 'utf8');
  const lib = createInterviewLibrary({ file: path.join(dir, 'config.json') });
  await lib.save({ enabled: true, root });

  const qPg = '宝洁八大问：请分享一次你和同事意见分歧，最后说服团队采纳你方案的经历。';
  const msgsPg = await lib.build({ question: qPg }, []);
  assert.equal(msgsPg.suggestionOnly, true, 'P&G 8 behavioral question with 0 personal hits must enable suggestionOnly');
  assert.equal(msgsPg.answerPolicy.suggestionOnly, true);
  assert.equal(msgsPg.answerPolicy.behavioral, true);

  const qStrict = '你交易过比特币吗？当时亏了多少？';
  const msgs = await lib.build({ question: qStrict }, []);
  assert.ok(msgs.blockedUnknown, 'past-tense unverified gap is marked UNKNOWN');
  assert.equal(msgs.suggestionOnly, true, 'blockedUnknown enables suggestionOnly even without tech keywords');
  assert.equal(msgs.answerPolicy.suggestionOnly, true);

  // If LLM outputs nothing or only UNKNOWN tags under suggestionOnly, parseAnswer synthesizes STAR oral answer
  const parsedEmpty = parseAnswer(msgs.blockedUnknown, msgsPg.evidence, true, msgsPg.answerPolicy);
  assert.ok(parsedEmpty.oral_answer.trim().length >= 60, 'suggestionOnly must synthesize non-empty speakable STAR fallback');
  assert.match(parsedEmpty.oral_answer, /^如果遇到这类情况，我会/);

  // If LLM outputs a hard refusal under suggestionOnly, parseAnswer replaces it with conditional STAR answer
  const parsedRefusal = parseAnswer('未在个人材料中找到相关个人经历，无法替你编造。抱歉，没有本人经历我不能回答。', msgsPg.evidence, true, msgsPg.answerPolicy);
  assert.match(parsedRefusal.oral_answer, /^如果遇到这类情况，我会/);

  // Strict callers without policy.suggestionOnly still suppress ungrounded oral text as existing tests require
  const parsedStrict = parseAnswer(msgs.blockedUnknown, msgs.evidence, true);
  assert.equal(parsedStrict.oral_answer, '');

  // fallbackMessages when material status is unknown also flags behavioral STAR as suggestionOnly
  const fb = fallbackMessages({ freeQuestion: '请讲一次你带领团队顶住DDL压力解决冲突的事' }, [], 'index_pending');
  assert.equal(fb.suggestionOnly, true);
  assert.equal(fb.answerPolicy.behavioral, true);
});

test('Issue A: requestTempFocus captures external foreground, re-asserts skipTaskbar, and restores foreground BEFORE disabling focusable', (t) => {
  const dir = tmpDir(t, 'mc-win-a-');
  const prefs = createWorkbenchPrefs({ file: path.join(dir, 'prefs.json') });
  const win = makeFakeWin();
  const callLog = [];
  let fg = '987654';
  const origSetFocusable = win.setFocusable;
  win.setFocusable = (v) => {
    callLog.push(['setFocusable', !!v]);
    origSetFocusable(v);
  };
  const winNative = {
    isAvailable: () => true,
    readWin32HwndString: () => '111222',
    getForegroundHwnd: () => fg,
    hideTaskbarTab: () => {
      callLog.push(['hideTaskbarTab']);
      return { ok: true, hidden: true };
    },
    restoreForeground: (_w, target) => {
      callLog.push(['restoreForeground', target]);
      fg = String(target);
      return { ok: true, restored: true };
    },
    ensureRenderVisible: () => ({ found: 1, repaired: 0, visible: true }),
    getPhysicalRect: () => ({ x: 120, y: 80, width: 1120, height: 740 }),
    setPhysicalRect: (_w, r) => r
  };

  let stealth = false;
  const wb = createWorkbenchWindow({
    prefs,
    screen: fakeScreen(),
    shortcuts: { register: () => true, unregister: () => {}, isRegistered: () => false },
    winNative,
    getStealth: () => stealth,
    setStealth: (v) => { stealth = !!v; win.setContentProtection(stealth); }
  });
  wb.attach(win);
  wb.enableSecurity({ scope: 'session' });
  wb.setMode('workbench');
  callLog.length = 0;

  wb.requestTempFocus(true);
  assert.ok(callLog.some(([k]) => k === 'hideTaskbarTab'), 'requestTempFocus(true) must re-assert Win32 DeleteTab via winNative.hideTaskbarTab');

  // Simulate cueDesk now holding foreground while typing
  fg = '111222';
  wb.requestTempFocus(false);
  const restoreIdx = callLog.findIndex(([k]) => k === 'restoreForeground');
  const unfocusIdx = callLog.findIndex(([k, v]) => k === 'setFocusable' && v === false);
  assert.ok(restoreIdx >= 0, 'requestTempFocus(false) must restore saved external foreground HWND');
  assert.ok(unfocusIdx > restoreIdx, 'restoreForeground must run BEFORE setFocusable(false)');
  assert.equal(fg, '987654');
  wb.dispose();
});

test('Issue D: capture protection is page-derived (Home capturable unless persistent security ON; independent interview/written prefs)', (t) => {
  const dir = tmpDir(t, 'mc-win-d-');
  const prefs = createWorkbenchPrefs({ file: path.join(dir, 'prefs.json') });
  const win = makeFakeWin();
  // Simulate legacy stale ui.stealth=true even though securityMode.enabled=false
  let stealth = true;
  const wb = createWorkbenchWindow({
    prefs,
    screen: fakeScreen(),
    shortcuts: { register: () => true, unregister: () => {}, isRegistered: () => false },
    getStealth: () => stealth,
    setStealth: (v) => { stealth = !!v; win.setContentProtection(stealth); }
  });

  // 1. Launching on Home with security off clears stale stealth immediately
  wb.attach(win);
  assert.equal(stealth, false);
  assert.equal(win.getContentProtection(), false);
  assert.equal(wb.getWindowState().allowCapture, true);

  // 2. Session-scoped security protects Workbench, drops protection on mid-session Home return, and restores on re-enter
  wb.setMode('workbench');
  wb.enableSecurity({ scope: 'session' });
  assert.equal(stealth, true);
  assert.equal(wb.getWindowState().sessionSecurityInBackground, false);

  wb.setMode('home');
  assert.equal(stealth, false, 'Mid-session return to Home with session security must leave Home capturable');
  assert.equal(wb.getWindowState().sessionSecurityInBackground, true);

  wb.setMode('workbench');
  assert.equal(stealth, true, 'Returning into protected interview must restore anti-capture');
  assert.equal(wb.getWindowState().sessionSecurityInBackground, false);

  // 3. Ending session clears protection back to default capturable Home
  wb.disableSecurity({ scope: 'session' });
  wb.setMode('home');
  assert.equal(stealth, false);

  // 4. Independent workbenchHideFromCapture vs writtenHideFromCapture
  wb.setMode('workbench');
  wb.setAllowCapture(false, 'workbench');
  assert.equal(stealth, true);
  wb.setMode('written');
  assert.equal(stealth, false, 'Written mode must stay capturable when only workbenchHideFromCapture is enabled');
  wb.setMode('home');
  assert.equal(stealth, false, 'Home stays capturable without persistent security');

  // 5. Persistent security hides even on Home
  wb.enableSecurity({ scope: 'persistent' });
  assert.equal(stealth, true);
  wb.disableSecurity({ scope: 'persistent', clearAutoLaunch: true });
  assert.equal(stealth, false);
  wb.dispose();
});

test('Issue B: Workbench uses linear bgAlpha, no 74% opaque floor or 0.94 third-pane fill, and clean 3-layer opacity separation', () => {
  const wbSrc = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/components/WorkbenchView.jsx'), 'utf8');
  const tpSrc = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/components/ThirdPane.jsx'), 'utf8');
  const swSrc = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/components/SharedWidgets.jsx'), 'utf8');
  const gpSrc = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/components/GearPopover.jsx'), 'utf8');
  const css = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/styles/app.css'), 'utf8');

  assert.equal(wbSrc.includes('1 - (1 - b) * (1 - b)'), false);
  assert.ok(wbSrc.includes('const bgAlpha = Math.max(0, Math.min(1, b));'));
  assert.ok(wbSrc.includes("isZeroBg ? ' is-zero-bg' : ''"));

  assert.equal(css.includes('max(0.74, var(--wb-bg-alpha'), false);
  assert.ok(css.includes('.mc-wb-shell.is-zero-bg'));
  assert.ok(css.includes('.mc-wb-shell.is-zero-bg .mc-composer-bar'));
  assert.ok(css.includes('.mc-wb-ctrl-layer') && css.includes('.mc-wb-read-layer'));

  const scrollBlock = css.slice(css.indexOf('.mc-wb-answer-scroll {'), css.indexOf('.mc-wb-answer-scroll {') + 220);
  assert.equal(scrollBlock.includes('opacity: var(--wb-answer-opacity'), false, '.mc-wb-answer-scroll container must not fade CTA buttons');

  assert.equal(tpSrc.includes('0.94'), false, 'ThirdPane must not hardcode 0.94 background opacity');
  assert.ok(wbSrc.includes('mc-field-hint mc-wb-ctrl-layer'));
  assert.ok(tpSrc.includes('mc-field-hint mc-wb-ctrl-layer'));
  assert.ok(wbSrc.includes('mc-wb-ctrl-layer') && wbSrc.includes('mc-wb-read-layer'));
  assert.ok(swSrc.includes('mc-wb-ctrl-layer') && swSrc.includes('mc-wb-read-layer'));
  assert.ok(gpSrc.includes('工具与列表') && gpSrc.includes('阅读内容'));
});
