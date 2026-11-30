/**
 * Pure presentation model for Written Mini Strip (笔试极简条).
 *
 * Bridges the 5 real exam scenarios between Mini Strip (glanceable short result)
 * and Standard Written Window (full reasoning, code, divergence check, follow-up):
 *   1. empty       -> clean single-line shortcut hint (drag area, no duplicate capture CTA)
 *   2. streaming   -> live progress (e.g. "已返回 1/2") + safe separate stop action
 *   3. error       -> in-place retry without creating duplicate questions or masking errors with old answers
 *   4. divergent   -> explicit "结果不同 · B / C" callout + 1-click "看解析"
 *   5. choice / short-text / long -> centered choice (no model-name waste), explicit short conclusion,
 *      or "含代码 · 看全文" / "长题解 · 看全文" (NEVER guesses choice letters out of code!)
 */

const PURE_CHOICE_RE = /^[A-H]+(?:\n[A-H]+)*$/;
const EXPLICIT_CONCLUSION_RE = /^(?:\*\*)?(?:答案|正确答案|最终答案|最终结果|结论|结果|输出|填空答案|选)(?:\*\*)?\s*(?:是|为)?\s*[:：]\s*(.+)$/;

export function normalizeChoiceOption(value) {
  const raw = String(value || '').trim();
  if (!raw || /```/.test(raw)) return '';
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const parseLine = (line) => {
    const cleaned = line
      .replace(/\*\*|`/g, '')
      .replace(/^(?:答案|正确答案|选项)\s*(?:是|为)?\s*[:：]?\s*/, '')
      .replace(/^(?:第\s*)?\d+\s*(?:题)?\s*[.、:：)）-]\s*/, '')
      .trim();
    const match = cleaned.match(/^[（(\[【]?\s*([A-H](?:[\s,，、/;；]*[A-H])*)\s*[)）\]】.。]?$/i);
    return match ? match[1].replace(/[\s,，、/;；]/g, '').toUpperCase() : null;
  };
  const opts = lines.map(parseLine);
  if (opts.every(Boolean)) return opts.join('\n');
  if (opts[0] && /^(?:原因|解析|解释|说明|因为|Explanation|Reason)[:：\s是]/i.test(lines[1] || '')) {
    return opts[0];
  }
  return '';
}

export function isPureChoiceText(value) {
  const choice = normalizeChoiceOption(value);
  return Boolean(choice && PURE_CHOICE_RE.test(choice));
}

function stripMarkdownInline(text) {
  return String(text || '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^#+\s*/, '')
    .replace(/^[-*•]\s*/, '')
    .trim();
}

export function extractExplicitShortConclusion(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return '';
  // Never inspect inside fenced code blocks when looking for a short conclusion.
  const withoutCode = raw.replace(/```[\s\S]*?```/g, '\n');
  const lines = withoutCode.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 4)) {
    const m = line.match(EXPLICIT_CONCLUSION_RE);
    if (m && m[1]) {
      const candidate = stripMarkdownInline(m[1]);
      if (candidate && candidate.length <= 36 && !/[{};]/.test(candidate)) {
        return candidate;
      }
    }
  }
  return '';
}

function hasCodeBlockOrCodeLikeBody(rawText) {
  const raw = String(rawText || '');
  if (/```/.test(raw)) return true;
  const codeLineHits = raw.split(/\r?\n/).filter(l =>
    /^\s*(?:def |class |function |const |let |var |int |long |void |public |private |#include|import |from |return |for\s*\(|while\s*\()/.test(l)
  ).length;
  return codeLineHits >= 2;
}

export function analyzeMiniQuestionState({ question, attempt, rows = [] }) {
  if (!question) {
    return { kind: 'empty' };
  }

  const isFollowup = Boolean(question.isFollowup);
  const attempts = Array.isArray(question.attempts) ? question.attempts : [];
  const priorDoneAttempt = attempts.find(a =>
    a && a.id !== attempt?.id && a.status === 'done' && (String(a.text || '').trim() || (a.modelResults || []).some(r => r.status === 'done' && String(r.text || '').trim()))
  ) || null;

  const doneRows = rows.filter(r => r.status === 'done' && String(r.text || '').trim());
  const errRows = rows.filter(r => r.status === 'error');
  const pendingRows = rows.filter(r => r.status === 'pending');

  // 1. Streaming / In-progress state
  if (attempt?.status === 'streaming' || pendingRows.length > 0) {
    const total = rows.length || 1;
    const doneCount = doneRows.length;
    const partialChoices = doneRows
      .map(r => normalizeChoiceOption(r.text))
      .filter(Boolean);
    return {
      kind: 'streaming',
      requestId: attempt?.requestId || attempt?.id || '',
      doneCount,
      totalCount: total,
      progressLabel: total > 1 ? `识题中 · 已返回 ${doneCount}/${total}` : (isFollowup ? '追问中…' : '识题中…'),
      partialPreview: partialChoices.length ? partialChoices.join(' / ') : '',
      isFollowup
    };
  }

  // 2. Failure state (explicit attempt error or zero done rows with errors)
  if (attempt?.status === 'error' || (rows.length > 0 && doneRows.length === 0)) {
    const rawErr = String(attempt?.error || errRows[0]?.error || '请求失败').trim();
    const shortErr = rawErr.length > 46 ? `${rawErr.slice(0, 46)}…` : rawErr;
    return {
      kind: 'error',
      title: isFollowup ? '追问失败' : '识题失败',
      errorText: shortErr,
      fullError: rawErr,
      hasPriorAnswer: Boolean(priorDoneAttempt),
      isFollowup
    };
  }

  // 3. Multi-model results (>= 2 returned or 1 done + 1 error)
  if (rows.length > 1) {
    const rowEntries = doneRows.map((r, idx) => {
      const choice = normalizeChoiceOption(r.text);
      return {
        id: r.id || `row-${idx}`,
        index: (r.index ?? idx) + 1,
        label: r.model || r.name || `模型 ${(r.index ?? idx) + 1}`,
        choice,
        text: String(r.text || '').trim(),
        hasCode: hasCodeBlockOrCodeLikeBody(r.text)
      };
    });

    const allPureChoice = rowEntries.length > 0 && rowEntries.every(e => Boolean(e.choice));
    if (allPureChoice) {
      const uniqueChoices = [...new Set(rowEntries.map(e => e.choice))];
      if (uniqueChoices.length > 1) {
        return {
          kind: 'divergent',
          choices: rowEntries.map(e => e.choice),
          displayChoices: rowEntries.map(e => e.choice).join(' / '),
          entries: rowEntries,
          errCount: errRows.length,
          summaryLabel: `结果不同 · ${rowEntries.map(e => e.choice).join(' / ')}`
        };
      }
      return {
        kind: 'choice',
        answer: uniqueChoices[0],
        agreedCount: rowEntries.length,
        totalCount: rows.length,
        errCount: errRows.length,
        copyText: uniqueChoices[0]
      };
    }

    // Multi-model non-choice: check if any contains code or long prose
    const anyCode = rowEntries.some(e => e.hasCode);
    const firstConclusion = rowEntries.map(e => extractExplicitShortConclusion(e.text)).find(Boolean) || '';
    return {
      kind: 'long',
      hasCode: anyCode,
      shortLine: firstConclusion,
      badge: anyCode ? '含代码 · 看全文' : '多模型题解 · 看解析',
      ctaLabel: anyCode ? '看全文' : '看解析',
      errCount: errRows.length,
      copyText: rowEntries[0]?.text || String(attempt?.text || '')
    };
  }

  // 4. Single-model result
  const singleText = String(doneRows[0]?.text || attempt?.text || '').trim();
  if (!singleText) {
    return {
      kind: 'error',
      title: isFollowup ? '追问未返回内容' : '未返回有效答案',
      errorText: '模型返回为空，可重试',
      fullError: '模型返回为空',
      hasPriorAnswer: Boolean(priorDoneAttempt),
      isFollowup
    };
  }

  const pureChoice = normalizeChoiceOption(singleText);
  if (pureChoice && PURE_CHOICE_RE.test(pureChoice)) {
    return {
      kind: 'choice',
      answer: pureChoice,
      agreedCount: 1,
      totalCount: 1,
      errCount: 0,
      copyText: pureChoice
    };
  }

  const hasCode = hasCodeBlockOrCodeLikeBody(singleText);
  const explicitShort = extractExplicitShortConclusion(singleText);
  const plainLines = singleText.split(/\r?\n/).map(stripMarkdownInline).filter(Boolean);

  if (!hasCode && plainLines.length <= 2 && plainLines.join(' ').length <= 42) {
    const cleanShort = plainLines.join('\n');
    return {
      kind: 'short-text',
      text: cleanShort,
      copyText: singleText
    };
  }

  if (hasCode) {
    return {
      kind: 'long',
      hasCode: true,
      shortLine: explicitShort,
      badge: '含代码 · 看全文',
      ctaLabel: '看全文',
      errCount: 0,
      copyText: singleText
    };
  }

  const fallbackFirst = plainLines[0] ? (plainLines[0].length > 30 ? `${plainLines[0].slice(0, 30)}…` : plainLines[0]) : '';
  return {
    kind: 'long',
    hasCode: false,
    shortLine: explicitShort || fallbackFirst,
    badge: explicitShort ? '看解析' : '长题解 · 看全文',
    ctaLabel: explicitShort ? '看解析' : '看全文',
    errCount: 0,
    copyText: singleText
  };
}
