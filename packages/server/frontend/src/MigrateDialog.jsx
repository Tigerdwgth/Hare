import { useEffect, useRef, useState } from 'react';
import { useTheme } from './theme';
import { shortMachineId } from './machine-name';
import { sessionAddress } from './session-list-utils';
import { shortConversationId } from './session-conversation';
import { formatEventTime } from './tasks';
import {
  MIGRATION_STEPS, MIGRATION_STATE_LABEL, FILE_KIND_LABEL, stepLabel, stepStatus, progressPercent, formatBytes,
  canConfirmMigration, canCancelMigration, retryAction, isRunningMigration, errorStepLabel, gitModeText,
  migrationRefLabel, migrationErrorText, orderMigrationCandidates, recommendedCandidate,
} from './migrations';
import { useT } from './i18n/react';
import { describeServerMessage, knowsServerCode } from './i18n/server-errors';
import { describeNotes } from './i18n/server-notes';
import { Icon } from './icons';
import { useDialogFocus } from './useDialogFocus';

// agent 跨机迁移对话框（docs/agent-tasks.md 5.2 / 5.7 / 6.1）：选目标机 → 看计划 → 确认 → 逐步进度 → 结果。
// 懒加载；外壳（固定定位的遮罩与卡片）由 Dashboard 给，这里只填满外壳。
// 关掉对话框不会取消迁移：迁移在 relay 上继续，会话行上有标记，点「迁移中…」回到这里看进度。

const btn = (T, tone) => ({
  padding: '4px 12px', borderRadius: T.radiusSm, cursor: 'pointer',
  fontSize: T.fontCaption, fontWeight: 600, fontFamily: T.fontSans,
  background: tone === 'accent' ? T.accentDim : tone === 'danger' ? T.dangerDim : 'transparent',
  color: tone === 'accent' ? T.accent : tone === 'danger' ? T.danger : T.textSecondary,
  border: `1px solid ${tone === 'accent' ? T.borderAccent : tone === 'danger' ? T.danger : T.border}`,
});

function Section({ title, children }) {
  const T = useTheme();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{title}</div>
      {children}
    </div>
  );
}

function Row({ label, children, mono }) {
  const T = useTheme();
  return (
    <div style={{ display: 'flex', gap: '8px', fontSize: T.fontCaption, minWidth: 0 }}>
      <span style={{ color: T.textMuted, width: '72px', flexShrink: 0 }}>{label}</span>
      <span style={{ color: T.textSecondary, minWidth: 0, flex: 1, wordBreak: 'break-all', fontFamily: mono ? T.fontMono : undefined }}>{children}</span>
    </div>
  );
}

/** warnings / blockers / finishPending 这类一句一行的列表。 */
function Notes({ items, tone, className, label }) {
  const T = useTheme();
  if (!items?.length) return null;
  const color = tone === 'danger' ? T.danger : tone === 'warning' ? T.warning : T.textSecondary;
  return (
    <ul className={className} aria-label={label} style={{ margin: 0, paddingLeft: '1.1rem', fontSize: T.fontCaption, color }}>
      {items.map((t, i) => <li key={i}>{t}</li>)}
    </ul>
  );
}

// ── ① 选目标机 ─────────────────────────────────────────────────

function CandidateList({ candidates, onPick, preselected }) {
  const T = useTheme();
  const t = useT();
  if (!candidates || candidates.loading) return <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.comparingMachines')}</div>;
  const list = orderMigrationCandidates(candidates.machines);
  if (!list.length) return <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.noCandidates')}</div>;
  const top = recommendedCandidate(list);
  return (
    <div role="listbox" aria-label={t('migrate.targetMachines')} style={{ border: `1px solid ${T.border}`, borderRadius: T.radiusSm, overflow: 'hidden' }}>
      {list.map((c, i) => {
        const blockers = describeNotes(c.blockers, c.blockerCodes), blocked = blockers.length > 0;
        return (
          <button
            key={c.machineId} type="button" className="migrate-candidate" data-machine={c.machineId}
            disabled={blocked} onClick={() => onPick(c.machineId)}
            aria-pressed={preselected ? c.machineId === preselected : undefined}
            title={blocked ? t('migrate.cannotMigrateTo', { reasons: blockers.join(t('tasks.reasonSeparator')) }) : c.machineId}
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '2px', width: '100%', textAlign: 'left',
              padding: '7px 10px', background: c.machineId === preselected ? T.accentDim : 'none', border: 'none', borderTop: i ? `1px solid ${T.border}` : 'none',
              cursor: blocked ? 'not-allowed' : 'pointer', opacity: blocked ? 0.45 : 1, fontFamily: T.fontSans,
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: T.fontCaption, color: T.textPrimary }}>
              <span style={{ fontWeight: 600 }}>{shortMachineId(c.machineId)}</span>
              {c === top && <span className="migrate-recommended" style={{ color: T.accent, fontSize: T.fontCaption, display: 'inline-flex', alignItems: 'center', gap: '3px' }}><Icon name="star" size={11} />{t('migrate.recommended')}</span>}
              <span style={{ flex: 1 }} />
              <span style={{ color: T.textMuted, fontSize: T.fontCaption }}>{t('migrate.score', { score: Math.round(c.score ?? 0) })}</span>
            </span>
            {c.reasons?.length > 0 && <span className="migrate-candidate-reasons" style={{ fontSize: T.fontCaption, color: T.textSecondary }}>{describeNotes(c.reasons, c.reasonCodes).join(' · ')}</span>}
            {blocked && <span className="migrate-candidate-blockers" style={{ fontSize: T.fontCaption, color: T.danger }}>{blockers.join(' · ')}</span>}
          </button>
        );
      })}
    </div>
  );
}

// ── ② 计划 ─────────────────────────────────────────────────────

function GitSummary({ git }) {
  const T = useTheme();
  const t = useT();
  if (!git) return <Row label={t('migrate.rowCode')}>{gitModeText(null)}</Row>;
  const carried = [
    t('migrate.gitUnpushed', { count: git.unpushed ?? 0 }),
    t('migrate.gitDirty', { count: git.dirty ?? 0 }),
    t('migrate.gitUntracked', { count: git.untracked ?? 0 }),
  ].join(' · ');
  return (
    <>
      <Row label={t('migrate.rowCodeSync')}>{gitModeText(git)}</Row>
      <Row label={t('migrate.rowRepo')} mono>{git.repoRoot} → {git.targetRepo}</Row>
      <Row label={t('migrate.rowCarried')}>
        <span className="migrate-git-state">{carried}</span>
      </Row>
      {git.skipped?.length > 0 && (
        <Row label={t('migrate.rowNotCarried')}>
          <span style={{ color: T.warning }}>{t('migrate.skippedSecrets', { count: git.skipped.length })}</span>
          <ul className="migrate-skipped" style={{ margin: '2px 0 0', paddingLeft: '1.1rem' }}>
            {git.skipped.map(s => <li key={s.path}><span style={{ fontFamily: T.fontMono }}>{s.path}</span>{t('migrate.skippedReason', { reason: s.reason })}</li>)}
          </ul>
        </Row>
      )}
    </>
  );
}

function FileTable({ files, totalBytes }) {
  const T = useTheme();
  const t = useT();
  return (
    <Section title={t('migrate.filesTitle', { count: files.length, size: formatBytes(totalBytes) })}>
      <div className="migrate-files" style={{ border: `1px solid ${T.border}`, borderRadius: T.radiusSm, maxHeight: '150px', overflowY: 'auto' }}>
        {files.map((f, i) => (
          <div key={`${f.kind}:${f.path}`} className="migrate-file" style={{ display: 'flex', gap: '8px', padding: '3px 8px', fontSize: T.fontCaption, borderTop: i ? `1px solid ${T.border}` : 'none' }}>
            <span style={{ color: T.textMuted, width: '9.5rem', flexShrink: 0 }}>{FILE_KIND_LABEL[f.kind] || f.kind}</span>
            <span title={f.path} style={{ flex: 1, minWidth: 0, fontFamily: T.fontMono, color: T.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl', textAlign: 'left' }}>{f.path}</span>
            <span style={{ color: T.textSecondary, flexShrink: 0 }}>{formatBytes(f.size)}</span>
          </div>
        ))}
      </div>
    </Section>
  );
}

function PlanView({ migration }) {
  const T = useTheme();
  const t = useT();
  const { plan } = migration;
  if (!plan) return null;
  // 选目标机时的原因有自己的 code；规划、确认时出的错带的是请求出错的那套 code
  const blockers = (plan.blockers ?? []).map((message, i) => {
    const note = plan.blockerCodes?.[i];
    return knowsServerCode(note?.code) ? describeServerMessage(note) : migrationErrorText({ code: note?.code, message });
  });
  return (
    <div className="migrate-plan" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <Section title={t('migrate.sectionLocation')}>
        <Row label={t('migrate.rowSourceDir')} mono>{shortMachineId(migration.source?.machineId)}:{plan.sourceCwd}</Row>
        <Row label={t('migrate.rowTargetDir')} mono><span className="migrate-target-cwd">{shortMachineId(migration.target?.machineId)}:{plan.targetCwd}</span></Row>
        <GitSummary git={plan.git} />
        {plan.resumeCommand && <Row label={t('migrate.rowResume')} mono>{plan.resumeCommand}</Row>}
      </Section>
      <FileTable files={plan.files || []} totalBytes={plan.totalBytes} />
      {plan.warnings?.length > 0 && <Section title={t('migrate.sectionWarnings')}><Notes items={plan.warnings} tone="warning" className="migrate-warnings" label={t('migrate.warningsLabel')} /></Section>}
      {blockers.length > 0 && (
        <Section title={t('migrate.sectionBlockers')}><Notes items={blockers} tone="danger" className="migrate-blockers" label={t('migrate.sectionBlockers')} /></Section>
      )}
      {!blockers.length && migration.state === 'planned' && (
        <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.confirmHint')}</div>
      )}
    </div>
  );
}

// ── ③ 进度与结果 ───────────────────────────────────────────────

/** 每一步前面的状态图标：完成打勾、进行中实心点、没轮到空心圈、失败叉 */
const STEP_ICON = { done: 'check', current: 'circle-dot', pending: 'circle', failed: 'x-circle' };

function StepProgress({ migration }) {
  const T = useTheme();
  const t = useT();
  const pct = progressPercent(migration);
  return (
    <ol className="migrate-steps" aria-label={t('migrate.progressLabel')} style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '5px' }}>
      {MIGRATION_STEPS.map(step => {
        const status = stepStatus(migration, step);
        const color = status === 'done' ? T.success : status === 'current' ? T.accent : status === 'failed' ? T.danger : T.textMuted;
        const label = step === migration.state ? stepLabel(migration) : MIGRATION_STATE_LABEL[step];
        return (
          <li key={step} data-step={step} data-status={status} style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: T.fontCaption }}>
            <span style={{ display: 'flex', gap: '8px', color: status === 'pending' ? T.textMuted : T.textPrimary }}>
              <span style={{ color, width: '1rem', display: 'inline-flex', justifyContent: 'center', alignItems: 'center' }}><Icon name={STEP_ICON[status]} size={14} /></span>
              <span className="migrate-step-label">{label}</span>
            </span>
            {step === 'copying' && status === 'current' && pct != null && (
              <span style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingLeft: '1.5rem' }}>
                <span role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
                  style={{ flex: 1, height: '5px', borderRadius: T.radiusPill, background: T.bgHover, overflow: 'hidden' }}>
                  <span style={{ display: 'block', width: `${pct}%`, height: '100%', background: T.accentFill, transition: 'width 0.3s' }} />
                </span>
                <span style={{ fontSize: T.fontCaption, color: T.textMuted }}>{formatBytes(migration.progress.bytes)} / {formatBytes(migration.progress.totalBytes)}</span>
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function DoneView({ migration, onOpenSession }) {
  const T = useTheme();
  const t = useT();
  const { target } = migration;
  return (
    <div className="migrate-done" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div style={{ fontSize: '0.82rem', color: T.success, fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
        <Icon name="check-circle" size={16} />
        <span>{t.rich('migrate.migratedTo', { location: <span className="migrate-new-location" style={{ fontFamily: T.fontMono }}>{target?.machineId}/{target?.sessionId}</span> })}</span>
      </div>
      {target?.sessionId && onOpenSession && (
        <div><button type="button" style={btn(T, 'accent')} onClick={() => onOpenSession({ machineId: target.machineId, sessionId: target.sessionId })}>{t('migrate.openNewSession')}</button></div>
      )}
      {migration.finishPending?.length > 0 && (
        <Section title={t('migrate.finishPendingTitle')}>
          <Notes items={migration.finishPending} tone="warning" className="migrate-finish-pending" label={t('migrate.finishPendingLabel')} />
        </Section>
      )}
    </div>
  );
}

function FailureView({ migration }) {
  const T = useTheme();
  const t = useT();
  const { error, rollback } = migration;
  const yesNo = (v, yes, no) => <span style={{ color: v ? T.success : T.danger }}>{v ? yes : no}</span>;
  return (
    <div className="migrate-failure" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div style={{ fontSize: '0.82rem', color: T.danger, fontWeight: 600 }}>
        {t(migration.state === 'rolling_back' ? 'migrate.rollingBack' : migration.state === 'rolled_back' ? 'migrate.rolledBack' : 'migrate.failedNoRollback')}
      </div>
      {error && <Row label={t('migrate.rowFailedAt')}><span className="migrate-error">{t('migrate.failedStep', { step: errorStepLabel(error.step), message: error.message ?? '' })}</span></Row>}
      {rollback && (
        <>
          <Row label={t('migrate.rowSourceSession')}>{yesNo(rollback.sourceRelaunched, t('migrate.sourceRestored'), t('migrate.sourceNotRestored'))}</Row>
          <Row label={t('migrate.rowTargetMachine')}>{yesNo(rollback.targetCleaned, t('migrate.targetCleaned'), t('migrate.targetNotCleaned'))}</Row>
        </>
      )}
      {rollback?.manual && (
        <Section title={t('migrate.manualTitle')}>
          <div className="migrate-manual" style={{ fontSize: T.fontCaption, color: T.textPrimary, whiteSpace: 'pre-wrap', background: T.bgBase, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: '6px 8px' }}>{rollback.manual}</div>
        </Section>
      )}
      {migration.state === 'failed' && (
        <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.failedHint')}</div>
      )}
    </div>
  );
}

function EventList({ events, now }) {
  const T = useTheme();
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!events?.length) return null;
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}
        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: T.textMuted, fontSize: T.fontCaption, display: 'inline-flex', alignItems: 'center', gap: '3px' }}
      ><Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />{t('migrate.eventLog', { count: events.length })}</button>
      {open && (
        <ul className="migrate-events" style={{ listStyle: 'none', margin: '4px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {events.map((e, i) => (
            <li key={i} style={{ display: 'flex', gap: '8px', fontSize: T.fontCaption }}>
              <span style={{ color: T.textMuted, flexShrink: 0 }}>{formatEventTime(e.at, now)}</span>
              <span style={{ color: T.textSecondary, wordBreak: 'break-word' }}>{e.text || e.kind}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── 外层 ───────────────────────────────────────────────────────

/** 当前迁移状态下的按钮。 */
function Actions({ migration, migrations, onRestart, onClose }) {
  const T = useTheme();
  const t = useT();
  const retry = retryAction(migration);
  const restart = ['canceled', 'rolled_back', 'blocked'].includes(migration.state);
  return (
    <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
      {canCancelMigration(migration) && <button type="button" style={btn(T)} onClick={() => migrations.cancel(migration.id)}>{t('migrate.cancelMigration')}</button>}
      {restart && <button type="button" style={btn(T)} onClick={onRestart}>{t('migrate.pickAgain')}</button>}
      {retry && <button type="button" style={btn(T, migration.state === 'failed' ? 'danger' : 'accent')} onClick={() => migrations.retry(migration.id)}>{retry}</button>}
      {(migration.state === 'planned' || migration.state === 'blocked') && (
        <button type="button" style={btn(T, 'accent')} disabled={!canConfirmMigration(migration)}
          title={canConfirmMigration(migration) ? undefined : t('migrate.cannotConfirm')}
          onClick={() => migrations.confirm(migration.id)}
        >{t('migrate.confirmMigration')}</button>
      )}
      {!canCancelMigration(migration) && <button type="button" style={btn(T)} onClick={onClose}>{t('common.close')}</button>}
    </div>
  );
}

function MigrationBody({ migration, migrations, onOpenSession, onRestart, onClose, now }) {
  const T = useTheme();
  const t = useT();
  const { state } = migration;
  return (
    <>
      <div style={{ fontSize: T.fontCaption, color: T.textSecondary }}>
        {t.rich('migrate.targetIs', { target: <span style={{ fontFamily: T.fontMono, color: T.textPrimary }}>{migrationRefLabel(migration.target)}</span> })}
        <span className="migrate-state" data-state={state} style={{ marginLeft: '10px', color: T.accent }}>{stepLabel(migration)}</span>
      </div>
      {state === 'planning' && <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.planningHint')}</div>}
      {(state === 'planned' || state === 'blocked') && <PlanView migration={migration} />}
      {state === 'blocked' && !migration.plan && migration.error && <div className="migrate-error" style={{ fontSize: T.fontCaption, color: T.danger }}>{migration.error.message}</div>}
      {(isRunningMigration(migration) || state === 'done' || state === 'rolled_back' || state === 'failed') && <StepProgress migration={migration} />}
      {state === 'done' && <DoneView migration={migration} onOpenSession={onOpenSession} />}
      {(state === 'rolling_back' || state === 'rolled_back' || state === 'failed') && <FailureView migration={migration} />}
      {state === 'canceled' && <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.canceledHint')}</div>}
      <EventList events={migration.events} now={now} />
      <Actions migration={migration} migrations={migrations} onRestart={onRestart} onClose={onClose} />
    </>
  );
}

/**
 * @param {{ session: {machineId:string, sessionId:string, title?:string, agent?:string, conversationId?:string},
 *           migrations: object, migrationId?: string|null,
 *           onOpenSession?: (ref:{machineId:string, sessionId:string}) => void, onClose: () => void }} props
 *   migrations 是 useMigrations 的返回值；migrationId 给了就直接看那条（会话菜单「迁移中…」）
 */
export default function MigrateDialog({ session, migrations, migrationId: initialId = null, initialTarget, onOpenSession, onClose }) {
  const T = useTheme();
  const t = useT();
  const [ownId, setOwnId] = useState(initialId);
  const [target, setTarget] = useState(initialTarget);
  const [planReq, setPlanReq] = useState(null);
  const [candidateReq, setCandidateReq] = useState(null);
  const [now] = useState(() => Date.now());
  const { requestCandidates, wsReady } = migrations;
  const recent = migrations.candidatesFor(session.machineId, session.sessionId);
  const candidates = recent && recent.requestId === candidateReq ? recent : null;
  const planReplyError = migrations.errorFor(planReq, null);
  const replyError = planReq ? planReplyError : candidates?.error;
  const existing = replyError?.code === 'conflict' && migrations.get(replyError.migrationId);
  const migrationId = ownId || migrations.migrationIdFor(planReq) || existing?.id;
  const migration = migrations.get(migrationId);

  const planError = !migrationId && planReplyError;
  const picking = !migrationId && !planReq;
  // 没有在看的迁移时拉候选机器（首次打开、「重新选择目标机」之后）；断线重连后，没拉到的再拉一次，已经有的不动
  const showList = picking || Boolean(planError);
  const listRef = useRef(null);
  useEffect(() => { listRef.current = candidates; });
  useEffect(() => {
    if (wsReady && showList && (!listRef.current || listRef.current.error)) setCandidateReq(requestCandidates(session.machineId, session.sessionId));
  }, [wsReady, showList, requestCandidates, session.machineId, session.sessionId]);
  const dialog = useDialogFocus(onClose);

  const error = planError || (picking ? candidates?.error : migrations.errorFor(null, migrationId));
  const pick = (to) => setPlanReq(migrations.plan(session.machineId, session.sessionId, to));
  const restart = () => { setOwnId(null); setPlanReq(null); setCandidateReq(null); setTarget(null); };

  return (
    <div ref={dialog} role="dialog" aria-modal="true" aria-label={t('migrate.dialogLabel')} className="hare-pop" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div className="page-header" style={{ display: 'flex', alignItems: 'center', gap: '8px', borderBottom: `1px solid ${T.border}` }}>
        <div className="page-title" style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0, padding: '12px 0 12px 14px' }}>
          <span style={{ fontSize: '0.9rem', fontWeight: 700, color: T.textPrimary, display: 'inline-flex', alignItems: 'center', gap: '6px' }}><Icon name="truck" size={16} />{t('migrate.title')}</span>
          <span title={sessionAddress(session)} style={{ fontFamily: T.fontMono, fontSize: T.fontCaption, color: T.textSecondary, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {shortMachineId(session.machineId)}/{session.title || session.sessionId}
          </span>
          {session.agent && <span style={{ fontSize: T.fontCaption, color: T.textMuted }}>{session.agent}{session.conversationId ? ` · ${shortConversationId(session.conversationId)}` : ''}</span>}
        </div>
        <button type="button" onClick={onClose} title={t('migrate.closeTitle')} aria-label={t('migrate.closeDialog')}
          style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: '2px 16px 2px 2px' }}><Icon name="close" size={16} /></button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 14px calc(12px + var(--safe-bottom, 0px))', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {error && (
          <div role="alert" className="migrate-inline-error" style={{ background: T.dangerDim, color: T.danger, borderRadius: T.radiusSm, padding: '6px 10px', fontSize: T.fontCaption }}>
            {migrationErrorText(error)}
          </div>
        )}
        {showList && (
          <Section title={t('migrate.pickTarget')}>
            <CandidateList candidates={candidates} preselected={target} onPick={target ? setTarget : pick} />
            {target && <button type="button" disabled={!candidates?.machines.some(c => c.machineId === target && !c.blockers.length)}
              style={{ color: T.accent, background: T.bgCard, border: `1px solid ${T.borderAccent}`, borderRadius: T.radiusSm, padding: '6px 10px' }}
              onClick={() => pick(target)}>{t('tasks.previewMigration', { to: shortMachineId(target) })}</button>}
          </Section>
        )}
        {planReq && !migrationId && !planError && <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.startingPlan')}</div>}
        {migrationId && !migration && <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>{t('migrate.migrationGone')}</div>}
        {migration && (
          <MigrationBody migration={migration} migrations={migrations} onOpenSession={onOpenSession} onRestart={restart} onClose={onClose} now={now} />
        )}
      </div>
    </div>
  );
}
