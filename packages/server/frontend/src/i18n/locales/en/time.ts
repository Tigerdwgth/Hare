// Time and size formats: the key set must match ../zh-CN/time.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/time';

const en: DomainShape<typeof zh> = {
  justNow: 'just now',
  never: 'never',
  minutesAgo: { one: '{count} minute ago', other: '{count} minutes ago' },
  hoursAgo: { one: '{count} hour ago', other: '{count} hours ago' },
  daysAgo: { one: '{count} day ago', other: '{count} days ago' },
  shortJustNow: 'now',
  shortMinutes: '{count}m',
  shortHours: '{count}h',
  shortDays: '{count}d',
  durationMinutes: { other: '{count} min' },
  durationHours: { one: '{count} hr', other: '{count} hr' },
  durationDays: { one: '{count} day', other: '{count} days' },
  durationSeconds: { other: '{count} s' },
};

export default en;
