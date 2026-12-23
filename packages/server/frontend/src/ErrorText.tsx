import type { ReactNode } from 'react';

/** 失败说明。默认是单独一行的红框；compact 用在列表、一排控件里：没有框，只有小号红字。 */
export default function ErrorText({ compact = false, children }: { compact?: boolean; children: ReactNode }) {
  return compact ? <span role="alert" className="error-text">{children}</span> : <div role="alert" className="form-error">{children}</div>;
}
