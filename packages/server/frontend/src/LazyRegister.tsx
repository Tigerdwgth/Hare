import type { ComponentProps } from 'react';
import { lazyPanel } from './lazy-chunk';
import { LazyPanel } from './LazyPanel';

const Register = lazyPanel(() => import('./Register'));

/** The sign-up form. Few visits need it, so it is not part of the first load. */
export default function LazyRegister(props: ComponentProps<typeof Register>) {
  return <LazyPanel><Register {...props} /></LazyPanel>;
}
