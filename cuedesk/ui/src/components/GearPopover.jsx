import React, { useEffect, useState } from 'react';
import { AnchoredPopover } from './AnchoredPopover.jsx';
import { CustomSelect } from './CustomSelect.jsx';
import { IconChevronRight, IconRefresh } from './Icons.jsx';
import { Switch } from './SharedWidgets.jsx';
export { WorkbenchShortcutsModal } from './WorkbenchShortcutsModal.jsx';

const STEPPER_DEFAULTS = {
  fontSize: 14,
  bgOpacity: 82,
  iconTextOpacity: 100,
  answerTextOpacity: 100,
  hoverOpacity: 8
};

function StepperRow({ label, ariaName, value, unit, min, max, step, defaultVal, title, onChange }) {
  const fullName = ariaName || label;
  return (
    <div className="mc-gear-row mc-gear-stepper-row" title={title}>
      <span className="mc-gear-stepper-label">{label}</span>
      <div className="mc-stepper-wrap">
        <div className="mc-stepper-pill">
          <button
            type="button"
            className="mc-stepper-seg"
            disabled={value <= min}
            onClick={() => onChange(Math.max(min, value - step))}
            aria-label={`减小${fullName}`}
          >
            −
          </button>
          <span className="mc-stepper-val">{value}{unit}</span>
          <button
            type="button"
            className="mc-stepper-seg"
            disabled={value >= max}
            onClick={() => onChange(Math.min(max, value + step))}
            aria-label={`增大${fullName}`}
          >
            +
          </button>
        </div>
        <button
          type="button"
          className="mc-stepper-reset"
          disabled={value === defaultVal}
          title={`重置${fullName}为 ${defaultVal}${unit}`}
          aria-label={`重置${fullName}`}
          onClick={() => onChange(defaultVal)}
        >
          <IconRefresh size={12} />
        </button>
      </div>
    </div>
  );
}

export function GearPopover({
  open,
  anchorRef,
  workbenchPrefs,
  windowState,
  onUpdatePrefs,
  onSetPreventFocus,
  onSetAllowCapture,
  onSetClickThrough,
  onToggleSecurity,
  onOpenShortcuts,
  onClose
}) {
  const [displays, setDisplays] = useState([]);
  const [error, setError] = useState('');
  const [confirmExitSecurity, setConfirmExitSecurity] = useState(false);
  const [exitingSecurity, setExitingSecurity] = useState(false);

  useEffect(() => {
    if (!open) {
      setConfirmExitSecurity(false);
      setExitingSecurity(false);
      return;
    }
    setError('');
    setConfirmExitSecurity(false);
    window.mc?.getDisplays?.().then(list => setDisplays(list || [])).catch(() => {});
  }, [open]);

  const securityLocked = Boolean(windowState?.securityMode?.enabled);
  const preventFocus = Boolean(windowState?.preventFocus);
  const allowCapture = windowState?.allowCapture !== false;
  const hideFromCapture = !allowCapture;
  const clickThrough = Boolean(windowState?.clickThrough);
  const autoCollapse = Boolean(workbenchPrefs?.autoCollapseChrome);
  const captureDisplayId = workbenchPrefs?.captureDisplayId || '';

  const answerOpacityVal = workbenchPrefs?.answerTextOpacity ?? STEPPER_DEFAULTS.answerTextOpacity;
  const hoverOpacityVal = workbenchPrefs?.hoverOpacity ?? STEPPER_DEFAULTS.hoverOpacity;
  const effectiveHoverAnswerPct = Math.round((answerOpacityVal * hoverOpacityVal) / 100);

  const safeAction = async (fn) => {
    setError('');
    try { await fn(); }
    catch (e) { setError(e?.message || '操作失败'); }
  };

  const handleConfirmExitSecurity = async () => {
    if (!onToggleSecurity || exitingSecurity) return;
    setExitingSecurity(true);
    setError('');
    try {
      await onToggleSecurity(false);
      setConfirmExitSecurity(false);
    } catch (e) {
      setError(e?.message || '退出安全模式失败');
    } finally {
      setExitingSecurity(false);
    }
  };

  const displayOptions = [
    { value: '', label: '默认屏幕' },
    ...displays.map(d => ({ value: d.id, label: d.label }))
  ];

  return (
    <AnchoredPopover
      open={open}
      anchorRef={anchorRef}
      placement="bottom"
      align="end"
      offset={8}
      width={242}
      estimatedHeight={430}
      zIndex={9999}
      className="mc-gear-popover"
      role="dialog"
      ariaLabel="浮窗设置"
      trapFocus
      autoFocus
      onClose={onClose}
    >
      <div className="mc-gear-row" title={securityLocked ? '安全模式已锁定不抢焦点' : '点击本窗不抢占外部编辑器焦点'}>
        <span>不抢焦点</span>
        <Switch
          checked={preventFocus}
          disabled={securityLocked}
          aria-label="不抢焦点"
          onChange={(v) => void safeAction(() => onSetPreventFocus(v))}
        />
      </div>

      <div className="mc-gear-row" title={securityLocked ? '已开启 · 由安全模式锁定' : '开启后在系统截屏与屏幕共享中隐藏本窗口'}>
        <span>从屏幕捕获中隐藏窗口</span>
        <Switch
          checked={hideFromCapture}
          disabled={securityLocked}
          aria-label="从屏幕捕获中隐藏窗口"
          onChange={(hide) => void safeAction(() => onSetAllowCapture(!hide))}
        />
      </div>

      {securityLocked && (
        <div className="mc-gear-security-lock" role="note">
          <div className="mc-gear-security-lock-row">
            <span>已开启 · 由安全模式锁定</span>
            {onToggleSecurity && !confirmExitSecurity && (
              <button
                type="button"
                className="mc-gear-link-btn"
                onClick={() => setConfirmExitSecurity(true)}
              >
                管理安全模式
              </button>
            )}
          </div>
          {confirmExitSecurity && (
            <div className="mc-gear-security-confirm" role="alertdialog" aria-label="确认退出安全模式">
              <div className="mc-gear-security-confirm-text">
                退出安全模式将解除「从屏幕捕获中隐藏窗口」「不抢焦点」与「窗口置顶」的强制锁定，确定退出吗？
              </div>
              <div className="mc-gear-security-confirm-actions">
                <button
                  type="button"
                  className="mc-btn mc-btn-sm"
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  disabled={exitingSecurity}
                  onClick={() => setConfirmExitSecurity(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="mc-btn mc-btn-sm mc-btn-danger"
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  disabled={exitingSecurity}
                  onClick={() => void handleConfirmExitSecurity()}
                >
                  {exitingSecurity ? '退出中…' : '确认退出'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="mc-gear-row" title="鼠标移出窗口后收起标题栏，仅保留答案内容">
        <span>自动收起标题栏</span>
        <Switch
          checked={autoCollapse}
          aria-label="自动收起标题栏"
          onChange={(v) => void onUpdatePrefs({ autoCollapseChrome: v })}
        />
      </div>

      <div className="mc-gear-row" title="正文区穿透到底层窗口；悬停顶栏按钮或退出条可操作">
        <span>鼠标穿透</span>
        <Switch
          checked={clickThrough}
          aria-label="鼠标穿透"
          onChange={(v) => void safeAction(async () => {
            await onSetClickThrough(v);
            if (v) onClose();
          })}
        />
      </div>

      <div className="mc-gear-row" style={{ gap: 6 }}>
        <span style={{ flexShrink: 0 }}>截取屏幕</span>
        <CustomSelect
          className="mc-filter-select"
          ariaLabel="截取屏幕选择"
          style={{ height: 26, fontSize: 11.5, flex: 1, minWidth: 0 }}
          align="end"
          zIndex={10050}
          value={captureDisplayId}
          options={displayOptions}
          onChange={(val) => void onUpdatePrefs({ captureDisplayId: val })}
        />
      </div>

      <div className="mc-dropdown-sep" />

      <button
        type="button"
        className="mc-gear-row"
        style={{ width: '100%', border: 0, background: 'transparent', textAlign: 'left' }}
        onClick={() => { onClose(); onOpenShortcuts(); }}
      >
        <span>快捷键</span>
        <IconChevronRight size={13} style={{ color: 'var(--text-muted)' }} />
      </button>

      <div className="mc-dropdown-sep" />

      <StepperRow
        label="字体大小"
        value={workbenchPrefs?.fontSize ?? STEPPER_DEFAULTS.fontSize}
        unit="px"
        min={10}
        max={24}
        step={1}
        defaultVal={STEPPER_DEFAULTS.fontSize}
        onChange={(v) => void onUpdatePrefs({ fontSize: v })}
      />

      <div className="mc-gear-section-label">透明度</div>
      <StepperRow
        label="背景"
        ariaName="背景透明度"
        value={workbenchPrefs?.bgOpacity ?? STEPPER_DEFAULTS.bgOpacity}
        unit="%"
        min={0}
        max={100}
        step={5}
        defaultVal={STEPPER_DEFAULTS.bgOpacity}
        onChange={(v) => void onUpdatePrefs({ bgOpacity: v })}
      />
      <StepperRow
        label="工具与列表"
        ariaName="工具与列表透明度"
        value={workbenchPrefs?.iconTextOpacity ?? STEPPER_DEFAULTS.iconTextOpacity}
        unit="%"
        min={0}
        max={100}
        step={5}
        defaultVal={STEPPER_DEFAULTS.iconTextOpacity}
        onChange={(v) => void onUpdatePrefs({ iconTextOpacity: v })}
      />
      <StepperRow
        label="阅读内容"
        ariaName="阅读内容透明度"
        value={answerOpacityVal}
        unit="%"
        min={0}
        max={100}
        step={5}
        defaultVal={STEPPER_DEFAULTS.answerTextOpacity}
        onChange={(v) => void onUpdatePrefs({ answerTextOpacity: v })}
      />
      <StepperRow
        label="移出保留"
        ariaName="移出后保留当前可见度比例"
        title={`移出窗口后保留当前可见度的 ${hoverOpacityVal}%（当前答案移出后约 ${effectiveHoverAnswerPct}%）`}
        value={hoverOpacityVal}
        unit="%"
        min={0}
        max={50}
        step={5}
        defaultVal={STEPPER_DEFAULTS.hoverOpacity}
        onChange={(v) => void onUpdatePrefs({ hoverOpacity: v })}
      />
      <div className="mc-gear-opacity-preview">
        移出后保留当前可见度的 {hoverOpacityVal}%（答案约 {effectiveHoverAnswerPct}%）
      </div>

      {error && (
        <div className="mc-alert mc-alert-err" style={{ marginTop: 4, padding: '6px 8px', fontSize: 11 }}>{error}</div>
      )}
    </AnchoredPopover>
  );
}
