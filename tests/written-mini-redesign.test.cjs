'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  WRITTEN_MINI_DEFAULT,
  WRITTEN_MINI_MIN
} = require('../cuedesk/tools/workbench-window.cjs');

async function loadMiniModel() {
  return import(pathToFileURL(path.resolve(__dirname, '../cuedesk/ui/src/core/writtenMiniModel.js')).href);
}

test('written-mini window bounds adopt safe 260x116 default and 220x108 minimum', () => {
  assert.deepEqual(WRITTEN_MINI_DEFAULT, { width: 260, height: 116 });
  assert.deepEqual(WRITTEN_MINI_MIN, [220, 108]);
});

test('writtenMiniModel covers all 5 core exam scenarios accurately without guessing choices from code', async () => {
  const { analyzeMiniQuestionState } = await loadMiniModel();

  // 1. Empty state
  assert.equal(analyzeMiniQuestionState({ question: null, attempt: null, rows: [] }).kind, 'empty');

  // 2. Single-model short choice ("BC")
  const q1 = { id: 'q1', prompt: '截图提问', attempts: [{ id: 'a1', status: 'done', text: '答案：BC' }] };
  const s1 = analyzeMiniQuestionState({
    question: q1,
    attempt: q1.attempts[0],
    rows: [{ id: 'r1', index: 0, name: 'm1', model: 'deepseek-flash', status: 'done', text: '答案：BC' }]
  });
  assert.equal(s1.kind, 'choice');
  assert.equal(s1.answer, 'BC');
  assert.equal(s1.copyText, 'BC');

  // 3a. Multi-model streaming (1/2 returned)
  const sStream = analyzeMiniQuestionState({
    question: q1,
    attempt: { id: 'a2', requestId: 'req-2', status: 'streaming' },
    rows: [
      { id: 'r1', index: 0, status: 'done', text: 'B' },
      { id: 'r2', index: 1, status: 'pending', text: '' }
    ]
  });
  assert.equal(sStream.kind, 'streaming');
  assert.equal(sStream.doneCount, 1);
  assert.equal(sStream.totalCount, 2);
  assert.match(sStream.progressLabel, /1\/2/);
  assert.equal(sStream.partialPreview, 'B');

  // 3b. Multi-model divergence ("B" vs "C")
  const sDiv = analyzeMiniQuestionState({
    question: q1,
    attempt: { id: 'a3', status: 'done' },
    rows: [
      { id: 'r1', index: 0, name: 'v1', model: 'm1', status: 'done', text: 'B' },
      { id: 'r2', index: 1, name: 'v2', model: 'm2', status: 'done', text: 'C' }
    ]
  });
  assert.equal(sDiv.kind, 'divergent');
  assert.equal(sDiv.displayChoices, 'B / C');
  assert.match(sDiv.summaryLabel, /结果不同/);

  // 4a. Long code answer: MUST NOT guess choice letter out of code!
  const codeText = '```python\ndef solve(A, B):\n    return A + B\n```\n时间复杂度 O(n)，请根据边界处理空数组。';
  const sCode = analyzeMiniQuestionState({
    question: q1,
    attempt: { id: 'a4', status: 'done', text: codeText },
    rows: [{ id: 'r1', index: 0, status: 'done', text: codeText }]
  });
  assert.equal(sCode.kind, 'long');
  assert.equal(sCode.hasCode, true);
  assert.match(sCode.badge, /含代码/);
  assert.equal(sCode.shortLine, '');

  // 4b. Code with explicit short conclusion line
  const codeWithConclusion = '结论：时间复杂度 O(n log n)\n```cpp\nint main() { return 0; }\n```';
  const sCodeConcl = analyzeMiniQuestionState({
    question: q1,
    attempt: { id: 'a4b', status: 'done', text: codeWithConclusion },
    rows: [{ id: 'r1', index: 0, status: 'done', text: codeWithConclusion }]
  });
  assert.equal(sCodeConcl.kind, 'long');
  assert.equal(sCodeConcl.hasCode, true);
  assert.equal(sCodeConcl.shortLine, '时间复杂度 O(n log n)');

  // 5. Follow-up request failure keeps prior answer indicator & requests in-place retry
  const qFail = {
    id: 'q-fail',
    isFollowup: true,
    attempts: [
      { id: 'old-ok', status: 'done', text: 'BC' },
      { id: 'new-err', status: 'error', error: '网络错误' }
    ]
  };
  const sErr = analyzeMiniQuestionState({
    question: qFail,
    attempt: qFail.attempts[1],
    rows: [{ id: 'new-err', index: 0, status: 'error', error: '网络错误' }]
  });
  assert.equal(sErr.kind, 'error');
  assert.equal(sErr.title, '追问失败');
  assert.equal(sErr.errorText, '网络错误');
  assert.equal(sErr.hasPriorAnswer, true);
});

test('2026-11-28 Written Mini & Standard visual/UX invariants hold in source code', () => {
  const wf = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/components/WrittenCompactView.jsx'), 'utf8');
  const gear = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/components/GearPopover.jsx'), 'utf8');
  const tip = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/core/globalTooltip.js'), 'utf8');
  const css = fs.readFileSync(path.resolve(__dirname, '../cuedesk/ui/src/styles/app.css'), 'utf8');

  // P1 #1: Mini opacity layers cleanly separated into --mc-icon-alpha & --mc-answer-alpha
  assert.ok(css.includes('.mc-wf-mini-header') && css.includes('opacity: var(--mc-icon-alpha, 1)'), 'Mini header must follow --mc-icon-alpha');
  assert.ok(css.includes('.mc-wf-mini-ctrl') && css.includes('.mc-wf-mini-answer'), 'Mini body must split control and answer opacity layers');
  assert.ok(css.includes('opacity: var(--mc-answer-alpha, 1)'), 'Mini answer layer must follow --mc-answer-alpha');

  // P1 #2: Mini root section attaches hover/focus handlers and supports auto-collapse without vertical jump
  assert.ok(wf.includes('shellHoverHandlers') && wf.includes('canAutoCollapseMini'), 'Mini root must bind hover/focus handlers and auto-collapse');
  assert.ok(css.includes('.mc-wf-mini.is-chrome-collapsed .mc-wf-mini-header'), 'CSS must collapse mini header on is-chrome-collapsed');
  assert.ok(wf.includes('data-click-through-passive={clickThrough ? \'true\' : undefined}'), 'Mini body must pass clicks through when clickThrough is enabled');

  // P1 #3: Standard empty-state controls use --mc-icon-alpha (decoupled from --mc-answer-alpha) & same-material glass buttons
  assert.ok(wf.includes('is-empty-state') && css.includes('.mc-wf-body.is-empty-state'), 'Standard empty state must bind --mc-icon-alpha');
  assert.ok(wf.includes('mc-wf-ghost-btn') && css.includes('.mc-wf-ghost-btn'), 'Standard empty buttons must use unified glass style');
  assert.equal(wf.includes('静默全屏'), false, 'Standard empty secondary button should read 全屏截题');

  // P1 #4: Mini error state includes in-place retry and streaming keeps Stop separate from Capture
  assert.ok(wf.includes('onRegenerateQuestion?.(selectedQuestion.id)'), 'Mini error must retry in-place via onRegenerateQuestion');
  assert.equal(wf.includes('mc-wf-mini-footer'), false, 'Redundant mini footer bar must be removed');
  assert.equal(wf.includes('暂存 {stagedImages.length}/12'), false, 'Empty 0/12 staging readout must be removed from mini');

  // P2 #1: D2 Mini Quick Settings overlay (font size moved into settings, explicit 回首页 & 更多设置)
  assert.ok(wf.includes('mc-wf-mini-settings') && wf.includes('更多设置') && wf.includes('回首页'), 'Mini D2 quick settings must live inside strip with explicit 更多设置 & 回首页');
  assert.ok(wf.includes('全屏截题') && wf.includes('miniCaptureMenuOpen'), 'Mini split capture button must expose mouse-accessible full-screen capture');

  // P2 #2: Tooltip resets left/top before offsetWidth measurement so narrow windows never wrap into 59px vertical columns
  assert.ok(tip.includes("tip.style.left = '0px'") && tip.includes('rawLeft = rect.right - tipW'), 'globalTooltip must reset left before measuring and expand leftward near right edge');
  assert.ok(css.includes('width: max-content;'), 'Tooltip must size naturally via max-content before clamping');

  // Security mode UX: positive phrasing, inline lock reason, 2-step confirmation for exit
  assert.ok(gear.includes('从屏幕捕获中隐藏窗口') && gear.includes('已开启 · 由安全模式锁定') && gear.includes('管理安全模式'), 'GearPopover must use positive anti-capture label and inline lock explanation');
  assert.ok(gear.includes('确认退出') && gear.includes('confirmExitSecurity'), 'GearPopover must require explicit confirmation before disabling security mode');
  assert.ok(gear.includes('移出后保留当前可见度的'), 'GearPopover must state relative hover-out fade transparently');
});
