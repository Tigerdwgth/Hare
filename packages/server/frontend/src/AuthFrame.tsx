import type { ReactNode } from 'react';
import { useKeepOpenTarget } from './deep-link';
import { useTheme } from './theme';
import mark from './assets/brand/mark.svg';
import markDark from './assets/brand/mark-dark.svg';

interface Props { title: string; error: string; tools?: ReactNode; dark?: boolean; children: ReactNode }

export default function AuthFrame({ title, error, tools, dark, children }: Props) {
  const T = useTheme();
  useKeepOpenTarget();
  return <main className="auth-page">
    <section className="auth-card">
      {tools && <div className="auth-tools">{tools}</div>}
      <header className="auth-heading">
        <img src={(dark ?? (T.mode === 'dark')) ? markDark : mark} alt="Hare" draggable={false} />
        <h1>{title}</h1>
      </header>
      {error && <p role="alert" className="form-error">{error}</p>}
      {children}
    </section>
  </main>;
}
