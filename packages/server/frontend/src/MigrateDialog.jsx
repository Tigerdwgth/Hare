import { useEffect, useState } from 'react';
import { useTheme } from './theme';
import { shortMachineId } from './machine-name';
import { shortConversationId } from './session-conversation';
import { formatEventTime } from './tasks';
import {
  MIGRATION_STEPS, MIGRATION_STATE_LABEL, FILE_KIND_LABEL, stepLabel, stepStatus, progressPercent, formatBytes,
  canConfirmMigration, canCancelMigration, retryAction, isRunningMigration, errorStepLabel, gitModeText,
  migrationRefLabel, migrationErrorText, orderMigrationCandidates, recommendedCandidate,
} from './migrations';

// agent 跨机迁移对话框（docs/agent-tasks.md 5.2 / 5.7 / 6.1）：选目标机 → 看计划 → 确认 → 逐步进度 → 结果。
// 懒加载；外壳（固定定位的遮罩与卡片）由 Dashboard 给，这里只填满外壳。
// 关掉对话框不会取消迁移：迁移在 relay 上继续，会话行上有标记，点「迁移中…」回到这里看进度。

const btn = (T, tone) => ({
  minHeight: '30px', padding: '4px 12px', borderRadius: T.radiusSm, cursor: 'pointer',
  fontSize: '0.76rem', fontWeight: 600, fontFamily: T.fontSans,
  background: tone === 'accent' ? T.accentDim : tone === 'danger' ? T.dangerDim : 'transparent',
  color: tone === 'accent' ? T.accent : tone === 'danger' ? T.danger : T.textSecondary,
  border: `1px solid ${tone === 'accent' ? T.borderAccent : tone === 'danger' ? T.danger : T.border}`,
});

function Section({ title, children }) {
  const T = useTheme();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <div style={{ fontSize: '0.7rem', color: T.textMuted }}>{title}</div>
      {children}
    </div>
  );
}

function Row({ label, children, mono }) {
  const T = useTheme();
  return (
    <div style={{ display: 'flex', gap: '8px', fontSize: '0.74rem', minWidth: 0 }}>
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
    <ul className={className} aria-label={label} style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.74rem', color }}>
      {items.map((t, i) => <li key={i}>{t}</li>)}
    </ul>
  );
}

// ── ① 选目标机 ─────────────────────────────────────────────────

function CandidateList({ candidates, onPick }) {
  const T = useTheme();
  if (!candidates || candidates.loading) return <div style={{ fontSize: '0.76rem', color: T.textMuted }}>正在比较各台机器…</div>;
  const list = orderMigrationCandidates(candidates.machines);
  if (!list.length) return <div style={{ fontSize: '0.76rem', color: T.textMuted }}>没有可迁去的在线机器</div>;
  const top = recommendedCandidate(list);
  return (
    <div role="listbox" aria-label="目标机器" style={{ border: `1px solid ${T.border}`, borderRadius: T.radiusSm, overflow: 'hidden' }}>
      {list.map((c, i) => {
        const blocked = c.blockers?.length > 0;
        return (
          <button
            key={c.machineId} type="button" className="migrate-candidate" data-machine={c.machineId}
            disabled={blocked} onClick={() => onPick(c.machineId)}
            title={blocked ? `不能迁过去：${c.blockers.join('；')}` : c.machineId}
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '2px', width: '100%', textAlign: 'left',
              padding: '7px 10px', background: 'none', border: 'none', borderTop: i ? `1px solid ${T.border}` : 'none',
              cursor: blocked ? 'not-allowed' : 'pointer', opacity: blocked ? 0.45 : 1, fontFamily: T.fontSans,
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', color: T.textPrimary }}>
              <span style={{ fontWeight: 600 }}>{shortMachineId(c.machineId)}</span>
              {c === top && <span className="migrate-recommended" style={{ color: T.accent, fontSize: '0.66rem' }}>★ 推荐</span>}
              <span style={{ flex: 1 }} />
              <span style={{ color: T.textMuted, fontSize: '0.68rem' }}>{Math.round(c.score ?? 0)} 分</span>
            </span>
            {c.reasons?.length > 0 && <span className="migrate-candidate-reasons" style={{ fontSize: '0.68rem', color: T.textSecondary }}>{c.reasons.join(' · ')}</span>}
            {blocked && <span className="migrate-candidate-blockers" style={{ fontSize: '0.68rem', color: T.danger }}>{c.blockers.join(' · ')}</span>}
          </button>
        );
      })}
    </div>
  );
}

// ── ② 计划 ─────────────────────────────────────────────────────

function GitSummary({ git }) {
  const T = useTheme();
  if (!git) return <Row label="代码">{gitModeText(null)}</Row>;
  return (
    <>
      <Row label="代码同步">{gitModeText(git)}</Row>
      <Row label="仓库" mono>{git.repoRoot} → {git.targetRepo}</Row>
      <Row label="带过去">
        <span className="migrate-git-state">未推送提交 {git.unpushed ?? 0} 个 · 未提交改动 {git.dirty ?? 0} 处 · 未跟踪文件 {git.untracked ?? 0} 个</span>
      </Row>
      {git.skipped?.length > 0 && (
        <Row label="不带">
          <span style={{ color: T.warning }}>疑似凭据、已跳过 {git.skipped.length} 个：</span>
          <ul className="migrate-skipped" style={{ margin: '2px 0 0', paddingLeft: '1.1rem' }}>
            {git.skipped.map(s => <li key={s.path}><span style={{ fontFamily: T.fontMono }}>{s.path}</span>（{s.reason}）</li>)}
          </ul>
        </Row>
      )}
    </>
  );
}

function FileTable({ files, totalBytes }) {
  const T = useTheme();
  return (
    <Section title={`要搬的文件（${files.length} 个，共 ${formatBytes(totalBytes)}）`}>
      <div className="migrate-files" style={{ border: `1px solid ${T.border}`, borderRadius: T.radiusSm, maxHeight: '150px', overflowY: 'auto' }}>
        {files.map((f, i) => (
          <div key={`${f.kind}:${f.path}`} className="migrate-file" style={{ display: 'flex', gap: '8px', padding: '3px 8px', fontSize: '0.7rem', borderTop: i ? `1px solid ${T.border}` : 'none' }}>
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
  const { plan } = migration;
  if (!plan) return null;
  return (
    <div className="migrate-plan" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <Section title="位置">
        <Row label="源目录" mono>{shortMachineId(migration.source?.machineId)}:{plan.sourceCwd}</Row>
        <Row label="目标目录" mono><span className="migrate-target-cwd">{shortMachineId(migration.target?.machineId)}:{plan.targetCwd}</span></Row>
        <GitSummary git={plan.git} />
        {plan.resumeCommand && <Row label="恢复命令" mono>{plan.resumeCommand}</Row>}
      </Section>
      <FileTable files={plan.files || []} totalBytes={plan.totalBytes} />
      {plan.warnings?.length > 0 && <Section title="注意"><Notes items={plan.warnings} tone="warning" className="migrate-warnings" label="注意事项" /></Section>}
      {plan.blockers?.length > 0 && (
        <Section title="无法迁移的原因"><Notes items={plan.blockers} tone="danger" className="migrate-blockers" label="无法迁移的原因" /></Section>
      )}
      {!plan.blockers?.length && migration.state === 'planned' && (
        <div style={{ fontSize: '0.7rem', color: T.textMuted }}>确认后会先结束源机上的 agent 进程（对话文件写完），再搬过去、在目标机恢复。</div>
      )}
    </div>
  );
}

// ── ③ 进度与结果 ───────────────────────────────────────────────

const STEP_MARK = { done: '✓', current: '●', pending: '○', failed: '✕' };

function StepProgress({ migration }) {
  const T = useTheme();
  const pct = progressPercent(migration);
  return (
    <ol className="migrate-steps" aria-label="迁移进度" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '5px' }}>
      {MIGRATION_STEPS.map(step => {
        const status = stepStatus(migration, step);
        const color = status === 'done' ? T.success : status === 'current' ? T.accent : status === 'failed' ? T.danger : T.textMuted;
        const label = step === migration.state ? stepLabel(migration) : MIGRATION_STATE_LABEL[step];
        return (
          <li key={step} data-step={step} data-status={status} style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '0.78rem' }}>
            <span style={{ display: 'flex', gap: '8px', color: status === 'pending' ? T.textMuted : T.textPrimary }}>
              <span style={{ color, width: '1rem', textAlign: 'center' }}>{STEP_MARK[status]}</span>
              <span className="migrate-step-label">{label}</span>
            </span>
            {step === 'copying' && status === 'current' && pct != null && (
              <span style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingLeft: '1.5rem' }}>
                <span role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
                  style={{ flex: 1, height: '5px', borderRadius: T.radiusPill, background: T.bgHover, overflow: 'hidden' }}>
                  <span style={{ display: 'block', width: `${pct}%`, height: '100%', background: T.accent, transition: 'width 0.3s' }} />
                </span>
                <span style={{ fontSize: '0.68rem', color: T.textMuted }}>{formatBytes(migration.progress.bytes)} / {formatBytes(migration.progress.totalBytes)}</span>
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
  const { target } = migration;
  return (
    <div className="migrate-done" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div style={{ fontSize: '0.82rem', color: T.success, fontWeight: 600 }}>
        ✓ 已迁到 <span className="migrate-new-location" style={{ fontFamily: T.fontMono }}>{target?.machineId}/{target?.sessionId}</span>
      </div>
      {target?.sessionId && onOpenSession && (
        <div><button type="button" style={btn(T, 'accent')} onClick={() => onOpenSession({ machineId: target.machineId, sessionId: target.sessionId })}>打开新会话</button></div>
      )}
      {migration.finishPending?.length > 0 && (
        <Section title="收尾还没做完（新会话已在目标机跑起来，不回滚）">
          <Notes items={migration.finishPending} tone="warning" className="migrate-finish-pending" label="未完成的收尾" />
        </Section>
      )}
    </div>
  );
}

function FailureView({ migration }) {
  const T = useTheme();
  const { error, rollback } = migration;
  const yesNo = (v, yes, no) => <span style={{ color: v ? T.success : T.danger }}>{v ? yes : no}</span>;
  return (
    <div className="migrate-failure" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div style={{ fontSize: '0.82rem', color: T.danger, fontWeight: 600 }}>
        {migration.state === 'rolling_back' ? '出错了，正在回滚…' : migration.state === 'rolled_back' ? '迁移失败，已回滚' : '迁移失败，回滚也没有完成'}
      </div>
      {error && <Row label="失败在"><span className="migrate-error">「{errorStepLabel(error.step)}」：{error.message}</span></Row>}
      {rollback && (
        <>
          <Row label="源会话">{yesNo(rollback.sourceRelaunched, '已在原窗格恢复', '没有恢复')}</Row>
          <Row label="目标机">{yesNo(rollback.targetCleaned, '本次新建的东西已清理', '没有清理')}</Row>
        </>
      )}
      {rollback?.manual && (
        <Section title="需要手工处理">
          <div className="migrate-manual" style={{ fontSize: '0.74rem', color: T.textPrimary, whiteSpace: 'pre-wrap', background: T.bgBase, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: '6px 8px' }}>{rollback.manual}</div>
        </Section>
      )}
      {migration.state === 'failed' && (
        <div style={{ fontSize: '0.7rem', color: T.textMuted }}>这个对话两边都暂时不能再跑（防止分叉），处理完后点「重试回滚」。</div>
      )}
    </div>
  );
}

function EventList({ events, now }) {
  const T = useTheme();
  const [open, setOpen] = useState(false);
  if (!events?.length) return null;
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}
        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: T.textMuted, fontSize: '0.7rem' }}
      >{open ? '▾' : '▸'} 过程记录（{events.length}）</button>
      {open && (
        <ul className="migrate-events" style={{ listStyle: 'none', margin: '4px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {events.map((e, i) => (
            <li key={i} style={{ display: 'flex', gap: '8px', fontSize: '0.7rem' }}>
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
  const retry = retryAction(migration);
  const restart = ['canceled', 'rolled_back', 'blocked'].includes(migration.state);
  return (
    <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
      {canCancelMigration(migration) && <button type="button" style={btn(T)} onClick={() => migrations.cancel(migration.id)}>取消迁移</button>}
      {restart && <button type="button" style={btn(T)} onClick={onRestart}>重新选择目标机</button>}
      {retry && <button type="button" style={btn(T, migration.state === 'failed' ? 'danger' : 'accent')} onClick={() => migrations.retry(migration.id)}>{retry}</button>}
      {(migration.state === 'planned' || migration.state === 'blocked') && (
        <button type="button" style={btn(T, 'accent')} disabled={!canConfirmMigration(migration)}
          title={canConfirmMigration(migration) ? undefined : '有无法迁移的原因，不能确认'}
          onClick={() => migrations.confirm(migration.id)}
        >确认迁移</button>
      )}
      {!canCancelMigration(migration) && <button type="button" style={btn(T)} onClick={onClose}>关闭</button>}
    </div>
  );
}

function MigrationBody({ migration, migrations, onOpenSession, onRestart, onClose, now }) {
  const T = useTheme();
  const { state } = migration;
  return (
    <>
      <div style={{ fontSize: '0.76rem', color: T.textSecondary }}>
        目标 <span style={{ fontFamily: T.fontMono, color: T.textPrimary }}>{migrationRefLabel(migration.target)}</span>
        <span className="migrate-state" data-state={state} style={{ marginLeft: '10px', color: T.accent }}>{stepLabel(migration)}</span>
      </div>
      {state === 'planning' && <div style={{ fontSize: '0.76rem', color: T.textMuted }}>正在规划：源机列出要搬的文件，目标机探测目录、agent 版本与登录态…</div>}
      {(state === 'planned' || state === 'blocked') && <PlanView migration={migration} />}
      {state === 'blocked' && !migration.plan && migration.error && <div className="migrate-error" style={{ fontSize: '0.76rem', color: T.danger }}>{migration.error.message}</div>}
      {(isRunningMigration(migration) || state === 'done' || state === 'rolled_back' || state === 'failed') && <StepProgress migration={migration} />}
      {state === 'done' && <DoneView migration={migration} onOpenSession={onOpenSession} />}
      {(state === 'rolling_back' || state === 'rolled_back' || state === 'failed') && <FailureView migration={migration} />}
      {state === 'canceled' && <div style={{ fontSize: '0.78rem', color: T.textMuted }}>已取消，什么都没动。</div>}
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
export default function MigrateDialog({ session, migrations, migrationId: initialId = null, onOpenSession, onClose }) {
  const T = useTheme();
  const [ownId, setOwnId] = useState(initialId);
  const [planReq, setPlanReq] = useState(null);
  const [now] = useState(() => Date.now());
  const { requestCandidates } = migrations;
  const migrationId = ownId || migrations.migrationIdFor(planReq);
  const migration = migrations.get(migrationId);

  // 没有在看的迁移时拉候选机器（首次打开、「重新选择目标机」之后）
  const picking = !migrationId && !planReq;
  useEffect(() => {
    if (picking) requestCandidates(session.machineId, session.sessionId);
  }, [picking, requestCandidates, session.machineId, session.sessionId]);
  const candidates = migrations.candidatesFor(session.machineId, session.sessionId);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const planError = planReq && !migrationId ? migrations.errorFor(planReq, null) : null;
  const error = planError || (picking ? candidates?.error : migrations.errorFor(null, migrationId));
  const pick = (to) => setPlanReq(migrations.plan(session.machineId, session.sessionId, to));
  const restart = () => { setOwnId(null); setPlanReq(null); };

  return (
    <div role="dialog" aria-label="迁移会话" className="hare-pop" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 14px', borderBottom: `1px solid ${T.border}` }}>
        <span style={{ fontSize: '0.9rem', fontWeight: 700, color: T.textPrimary }}>🚚 迁移</span>
        <span style={{ fontFamily: T.fontMono, fontSize: '0.76rem', color: T.textSecondary, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {shortMachineId(session.machineId)}/{session.title || session.sessionId}
        </span>
        {session.agent && <span style={{ fontSize: '0.68rem', color: T.textMuted }}>{session.agent}{session.conversationId ? ` · ${shortConversationId(session.conversationId)}` : ''}</span>}
        <span style={{ flex: 1 }} />
        <button type="button" onClick={onClose} title="关闭（Esc）；进行中的迁移不会因此停下" aria-label="关闭迁移对话框"
          style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: '0.9rem' }}>✕</button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {error && (
          <div role="alert" className="migrate-inline-error" style={{ background: T.dangerDim, color: T.danger, borderRadius: T.radiusSm, padding: '6px 10px', fontSize: '0.76rem' }}>
            {migrationErrorText(error)}
          </div>
        )}
        {(picking || planError) && (
          <Section title="迁到哪台机器">
            <CandidateList candidates={candidates} onPick={pick} />
          </Section>
        )}
        {planReq && !migrationId && !planError && <div style={{ fontSize: '0.76rem', color: T.textMuted }}>正在发起规划…</div>}
        {migrationId && !migration && <div style={{ fontSize: '0.76rem', color: T.textMuted }}>这条迁移记录已经不在了</div>}
        {migration && (
          <MigrationBody migration={migration} migrations={migrations} onOpenSession={onOpenSession} onRestart={restart} onClose={onClose} now={now} />
        )}
      </div>
    </div>
  );
}
