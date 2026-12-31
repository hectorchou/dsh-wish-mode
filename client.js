/* Wish mode — browser half.
 *
 * A prominent switch in the input dock strip (above the composer, beside the
 * native goal bar). Off shows a switch; turning it on asks for confirmation
 * inline and runs `/wish on`; on shows the running state, the goal summary, a
 * compact objective input that runs `/wish start <objective>`, and a switch to
 * turn it off with `/wish off`. State comes from the existing `permissions`
 * and `goal` Session projections.
 *
 * The module factory is loaded by the host Client module loader; React comes
 * from the browser module table. Styling uses only `--dsw-alias-*` tokens.
 */
window.__ModuleLoader__.load({
  id: '@hectorchou/dsh-wish-mode',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useCallback, useEffect, useRef } = React;

    const NS = 'wishMode';
    const zh = {
      title: '许愿模式',
      off: '关闭',
      on: '运行中',
      hintOff: '给出目标后全程自主执行，直到交付',
      switchAria: '切换许愿模式',
      confirmText: '开启「会话级」完全权限：审批自动同意、提问自动答复，保持开启直到手动关闭。若直接输入目标许愿（/wish 目标），将按「单目标愿望合同」执行：带外部副作用边界与预算保险丝，目标完成后自动恢复原权限。',
      confirm: '开启并授权',
      cancel: '取消',
      objectivePlaceholder: '描述你的目标，例如：做一个能离线运行的待办网页',
      submit: '许愿',
      submitting: '执行中…',
      goalLoading: '读取目标…',
      noGoal: '尚未设置目标：在下方输入框许愿，或直接发送消息（模型会自动创建目标）。',
      phaseActive: '进行中',
      phasePaused: '已暂停',
      phaseBlocked: '受阻',
      phaseComplete: '已完成',
      rounds: '轮次',
      turnOff: '关闭',
      loadFailed: '操作失败：',
      commandMissing: '宿主未提供 /wish 命令（插件未激活？）',
      enabledAndDescribe: '许愿模式已开启。在下方输入目标，或直接在输入框描述目标。',
      contractBtn: '合同详情',
      contractTitle: '在对话中查看当前愿望合同的边界、预算与统计',
      rollbackBtn: '撤回改动',
      rollbackConfirm: '确认撤回',
      rollbackCancel: '取消撤回',
      rollbackTitle: '恢复到许愿前的文件内容，并删除许愿期间新建的文件（结果输出到对话）',
    };
    const en = {
      title: 'Wish mode',
      off: 'Off',
      on: 'Running',
      hintOff: 'Give a goal; it runs autonomously until delivery',
      switchAria: 'Toggle wish mode',
      confirmText: 'Turning this on grants session-wide full access until turned off. For a goal-scoped wish contract with boundaries, budgets and auto-downgrade on completion, enter an objective below (/wish <objective>).',
      confirm: 'Enable and grant',
      cancel: 'Cancel',
      objectivePlaceholder: 'Describe your goal, e.g. build an offline todo web app',
      submit: 'Make a wish',
      submitting: 'Working…',
      goalLoading: 'Reading goal…',
      noGoal: 'No goal yet: enter one below, or just send a message (the model creates the goal).',
      phaseActive: 'Active',
      phasePaused: 'Paused',
      phaseBlocked: 'Blocked',
      phaseComplete: 'Complete',
      rounds: 'Rounds',
      turnOff: 'Turn off',
      loadFailed: 'Action failed: ',
      commandMissing: 'The host offers no /wish command (plugin not active?)',
      enabledAndDescribe: 'Wish mode is on. Enter the objective below or describe it in the composer.',
      contractBtn: 'Contract',
      contractTitle: 'Show the active wish contract in the conversation',
      rollbackBtn: 'Undo edits',
      rollbackConfirm: 'Confirm undo',
      rollbackCancel: 'Cancel',
      rollbackTitle: 'Restore files backed up since wish start and remove files created during it',
    };

    const CSS = `
.wm-dock {
  box-sizing: border-box;
  width: calc(100% - 4 * var(--dsh-composer-dock-inset, 12px) - 2 * var(--dsh-composer-side-clearance, 0px));
  margin: 0 auto;
  padding-bottom: 6px;
}
.wm-bar {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  max-width: calc(var(--dsh-composer-card-max-width, 720px) - 4 * var(--dsh-composer-dock-inset, 12px));
  min-height: 40px;
  margin: 0 auto;
  padding: 6px 10px 6px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-1);
  transition: border-color .15s ease, background .15s ease;
}
.wm-bar.wm-on {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-layer-1));
}
.wm-glyph { display: inline-flex; flex: none; color: var(--dsw-alias-label-tertiary); }
.wm-bar.wm-on .wm-glyph { color: var(--dsw-alias-brand-primary); }
.wm-main { display: flex; flex-direction: column; min-width: 0; flex: 1; gap: 0; }
.wm-titleRow { display: flex; align-items: center; gap: 6px; min-width: 0; }
.wm-title { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.wm-state { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.wm-bar.wm-on .wm-state { color: var(--dsw-alias-brand-primary); font-weight: 600; }
.wm-sub { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wm-switch {
  position: relative; flex: none; display: inline-flex; align-items: center;
  width: 40px; height: 22px; padding: 0; border: none; border-radius: 999px;
  background: var(--dsw-alias-border-l2); cursor: pointer; transition: background .15s ease;
}
.wm-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); }
.wm-switch:disabled { opacity: .5; cursor: default; }
.wm-knob {
  position: absolute; top: 2px; left: 2px; width: 18px; height: 18px; border-radius: 999px;
  background: var(--dsw-alias-bg-base); box-shadow: 0 1px 2px rgba(0,0,0,.25); transition: transform .15s ease;
}
.wm-switch[aria-checked="true"] .wm-knob { transform: translateX(18px); }
.wm-confirm {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; width: 100%;
  padding: 2px 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary);
}
.wm-confirmText { flex: 1 1 280px; min-width: 200px; }
.wm-btn {
  display: inline-flex; align-items: center; justify-content: center; height: 28px; padding: 0 12px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent;
  color: var(--dsw-alias-label-primary); font-size: 12px; font-weight: 500; cursor: pointer;
}
.wm-btn:disabled { opacity: .5; cursor: default; }
.wm-btn.wm-primary { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-brand-primary); color: #fff; }
.wm-form { display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; }
.wm-input {
  flex: 1; min-width: 0; height: 30px; padding: 0 10px; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); outline: none;
}
.wm-input:focus { border-color: var(--dsw-alias-brand-primary); }
.wm-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.wm-goal {
  display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; font-size: 12px; line-height: 16px;
  color: var(--dsw-alias-label-secondary); overflow: hidden;
}
.wm-goalText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wm-phase {
  flex: none; font-size: 11px; line-height: 16px; padding: 0 6px; border-radius: 999px;
  background: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary);
}
.wm-phase.wm-phase-active { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent); color: var(--dsw-alias-brand-primary); }
.wm-phase.wm-phase-blocked { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent); color: var(--dsw-alias-state-warn-primary); }
.wm-phase.wm-phase-complete { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); color: var(--dsw-alias-state-success-primary); }
.wm-tools { display: flex; align-items: center; gap: 6px; flex: none; flex-wrap: wrap; padding-top: 2px; }
.wm-mini { height: 22px; padding: 0 8px; font-size: 11px; border-radius: 6px; font-weight: 400; }
.wm-mini.wm-danger { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.wm-error { flex: 1 1 100%; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.wm-spark { width: 16px; height: 16px; display: block; }
`;

    function SparkGlyph() {
      return h('svg', { className: 'wm-spark', viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M12 2.5l2.1 6.2 6.4 2.3-6.4 2.3L12 19.5l-2.1-6.2L3.5 11l6.4-2.3L12 2.5z', fill: 'currentColor' }),
        h('circle', { cx: 18.5, cy: 4.5, r: 1.4, fill: 'currentColor' }),
        h('circle', { cx: 5, cy: 18, r: 1, fill: 'currentColor' }));
    }

    function WishDock(props) {
      const { useProjection, t, runCommand } = props;
      const permissions = useProjection('permissions');
      const goalProjection = useProjection('goal');
      const wishOn = permissions !== undefined && permissions !== null && permissions.currentValue === 'wish';
      const goal = goalProjection === undefined || goalProjection === null ? goalProjection : goalProjection.goal;
      const [confirming, setConfirming] = useState(false);
      const [confirmingRollback, setConfirmingRollback] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [draft, setDraft] = useState('');
      const busyRef = useRef(false);

      // A new goal or a completed confirmation leaves no stale confirmation open.
      useEffect(() => {
        if (wishOn) setConfirming(false);
        else setConfirmingRollback(false);
      }, [wishOn]);

      const invoke = useCallback(async (line) => {
        if (busyRef.current) return false;
        busyRef.current = true;
        setBusy(true);
        setError(null);
        try {
          const result = await runCommand(line);
          if (!result.ok) {
            setError(result.error || t('commandMissing'));
            return false;
          }
          return true;
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
          return false;
        } finally {
          busyRef.current = false;
          setBusy(false);
        }
      }, [runCommand, t]);

      const toggle = useCallback(() => {
        if (wishOn) {
          setConfirming(false);
          void invoke('/wish off');
        } else if (confirming) {
          void invoke('/wish on').then((ok) => { if (ok) setConfirming(false); });
        } else {
          setConfirming(true);
        }
      }, [wishOn, confirming, invoke]);

      const submitObjective = useCallback(async () => {
        const objective = draft.trim();
        if (objective.length === 0 || busyRef.current) return;
        const ok = await invoke(`/wish start ${objective}`);
        if (ok) setDraft('');
      }, [draft, invoke]);

      const onKeyDown = useCallback((event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void submitObjective();
        }
      }, [submitObjective]);

      const phase = goal && goal.phase !== undefined ? goal.phase : undefined;
      const phaseLabel = phase === 'active' ? t('phaseActive')
        : phase === 'paused' ? t('phasePaused')
          : phase === 'blocked' ? t('phaseBlocked')
            : phase === 'complete' ? t('phaseComplete')
              : undefined;
      const roundsText = goalProjection && goalProjection.roundsStarted !== undefined && goal !== null && goal !== undefined && goal.maxGoalRounds !== undefined
        ? `${t('rounds')} ${goalProjection.roundsStarted}/${goal.maxGoalRounds}` : '';

      return h('div', { className: 'wm-dock', 'data-wish-mode': wishOn ? 'on' : 'off' },
        h('style', null, CSS),
        h('div', { className: `wm-bar${wishOn ? ' wm-on' : ''}` },
          h('span', { className: 'wm-glyph' }, h(SparkGlyph)),
          h('div', { className: 'wm-main' },
            h('div', { className: 'wm-titleRow' },
              h('span', { className: 'wm-title' }, t('title')),
              h('span', { className: 'wm-state' }, wishOn ? t('on') : t('off'))),
            confirming
              ? h('div', { className: 'wm-confirm' },
                h('span', { className: 'wm-confirmText' }, t('confirmText')),
                h('button', { type: 'button', className: 'wm-btn wm-primary', disabled: busy, onClick: toggle }, t('confirm')),
                h('button', { type: 'button', className: 'wm-btn', disabled: busy, onClick: () => setConfirming(false) }, t('cancel')))
              : wantSub(wishOn, confirming, goal, goalProjection, phaseLabel, roundsText, t, draft, setDraft, submitObjective, busy, onKeyDown)),
            wishOn && !confirming
              ? h('div', { className: 'wm-tools' },
                h('button', { type: 'button', className: 'wm-btn wm-mini', disabled: busy, title: t('contractTitle'), onClick: () => { void invoke('/wish contract'); } }, t('contractBtn')),
                confirmingRollback
                  ? h(React.Fragment, null,
                    h('button', { type: 'button', className: 'wm-btn wm-mini wm-danger', disabled: busy, onClick: () => { void invoke('/wish rollback').then(() => setConfirmingRollback(false)); } }, t('rollbackConfirm')),
                    h('button', { type: 'button', className: 'wm-btn wm-mini', disabled: busy, onClick: () => setConfirmingRollback(false) }, t('rollbackCancel')))
                  : h('button', { type: 'button', className: 'wm-btn wm-mini', disabled: busy, title: t('rollbackTitle'), onClick: () => setConfirmingRollback(true) }, t('rollbackBtn')))
              : null,
          h('button', {
            type: 'button',
            role: 'switch',
            className: 'wm-switch',
            'aria-checked': wishOn,
            'aria-label': t('switchAria'),
            disabled: busy,
            onClick: toggle,
          }, h('span', { className: 'wm-knob' })),
          error !== null ? h('span', { className: 'wm-error', role: 'alert' }, `${t('loadFailed')}${error}`) : null));
    }

    function wantSub(wishOn, confirming, goal, goalProjection, phaseLabel, roundsText, t, draft, setDraft, submitObjective, busy, onKeyDown) {
      if (confirming) return null;
      if (!wishOn) return h('span', { className: 'wm-sub' }, t('hintOff'));
      if (goal === undefined) return h('span', { className: 'wm-sub' }, t('goalLoading'));
      if (goal === null) {
        return h('div', { className: 'wm-form' },
          h('input', {
            className: 'wm-input',
            type: 'text',
            value: draft,
            placeholder: t('objectivePlaceholder'),
            'aria-label': t('objectivePlaceholder'),
            disabled: busy,
            onChange: event => setDraft(event.target.value),
            onKeyDown,
          }),
          h('button', { type: 'button', className: 'wm-btn wm-primary', disabled: busy || draft.trim().length === 0, onClick: () => { void submitObjective(); } },
            busy ? t('submitting') : t('submit')));
      }
      if (phaseLabel !== undefined) {
        return h('div', { className: 'wm-goal' },
          h('span', { className: `wm-phase wm-phase-${goal.phase}` }, phaseLabel),
          h('span', { className: 'wm-goalText', title: goal.objective }, goal.objective),
          roundsText.length > 0 ? h('span', { className: 'wm-state' }, roundsText) : null);
      }
      return null;
    }

    return {
      inject: ['slots', 'sessions', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'wish-mode: client dictionaries');
        const sessions = ctx.sessions;
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'wish-mode',
          order: 5,
          locale: NS,
          inject: (sessionId) => ({
            runCommand: async (line) => {
              const live = sessions.binding(sessionId)?.session;
              if (live === undefined) return { ok: false, error: 'This session is not materialized yet.' };
              try {
                const result = await live.command(line);
                if (!result.ok) return { ok: false, error: `${result.error.code}: ${result.error.message}` };
                if (!result.value.matched) return { ok: false, error: null };
                return { ok: true };
              } catch (failure) {
                return { ok: false, error: failure instanceof Error ? failure.message : String(failure) };
              }
            },
          }),
        }, WishDock));
      },
    };
  },
});
