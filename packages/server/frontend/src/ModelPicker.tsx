import { useId, type CSSProperties } from 'react';
import { effortInput, modelInput, OWN_PICKERS, useAgentModels, type ModelContext } from './agent-model';
import { useT } from './i18n/react';
import { KEY_PRESS } from './mobile/key-press';
import { useTheme } from './theme';
import './model-picker.css';

type Props = {
  context: ModelContext;
  /** Bytes for the terminal. The agent answers there; what is marked here is only ever what it noted itself. */
  onSend: (text: string) => void;
  /** The agent waits for an answer in the terminal: a command typed now could give one */
  asking: boolean;
};

/** The models an agent can be switched to and a bar with its efforts. Mounted when it opens, so that it shows what is used now. */
export default function ModelPicker({ context, onSend, asking }: Props) {
  const t = useT();
  const T = useTheme();
  const id = useId();
  const reply = useAgentModels(context);
  const harness = context.harness!;
  const colors = {
    '--pick-key': T.termKey, '--pick-text': T.termText, '--pick-muted': T.termMuted, '--pick-dim': T.termAccentDim,
    '--pick-accent': T.termAccent, '--pick-fill': T.termAccentFill, '--pick-on-fill': T.termOnAccent, '--pick-font': T.fontSans,
  } as CSSProperties;
  const own = OWN_PICKERS[harness];
  const note = (text: string) => <p className="model-picker-note">{text}</p>;

  let content;
  if (asking) content = note(t('terminal.modelAnswerFirst'));
  else if (own) {
    content = <div className="model-picker-models">
      <button type="button" {...KEY_PRESS} onClick={() => onSend(own.model)}>{t('terminal.modelOpenList')}</button>
      <button type="button" {...KEY_PRESS} onClick={() => onSend(own.effort)}>{t(harness === 'opencode' ? 'terminal.effortNext' : 'terminal.effortOpen')}</button>
    </div>;
  } else if (!reply) content = note(t('terminal.skillsLoading'));
  else if ('error' in reply) content = note(reply.error);
  else {
    const { models, model, name, effort, effortFixedBy } = reply;
    // Before the first answer the model is not known. Every model of Claude's list takes the same efforts
    const efforts = (models.find(m => m.id === model) ?? (harness === 'claude' ? models[0] : undefined))?.efforts ?? [];
    const level = efforts.indexOf(effort ?? '');
    content = <>
      <div id={`${id}m`} className="model-picker-label">{t('terminal.model')}{name && <span>{name}</span>}</div>
      <div role="group" aria-labelledby={`${id}m`} className="model-picker-models">
        {models.map(m => <button key={m.id} type="button" {...KEY_PRESS} aria-pressed={m.id === model} onClick={() => onSend(modelInput(harness, m.id, reply))}>{m.name}</button>)}
      </div>
      {efforts.length > 0 && <>
        <div id={`${id}e`} className="model-picker-label">{t('terminal.effort')}</div>
        <fieldset role="group" aria-labelledby={`${id}e`} disabled={!!effortFixedBy} className="model-picker-efforts">
          {efforts.map((e, i) => <button key={e} type="button" {...KEY_PRESS} aria-pressed={i === level} className={i < level ? 'below' : ''}
            onClick={() => onSend(effortInput(harness, e))}>{e}</button>)}
        </fieldset>
      </>}
      {effortFixedBy && note(t('terminal.effortFixed', { name: effortFixedBy }))}
      {note(t(harness === 'codex' ? 'terminal.modelCodexNote' : 'terminal.modelClaudeNote'))}
    </>;
  }
  return <div className="model-picker" style={colors}>{content}</div>;
}
