import { useEffect, useState } from 'react';
import { readApiObject } from './api-json';
import type { Profile } from './profile';

export function useAccountProfile(token: string) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/me', { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then(readApiObject<Profile>)
      .then(data => {
        if (!controller.signal.aborted) {
          setProfile(data);
          setError(null);
        }
      }, (reason: Error) => {
        if (!controller.signal.aborted) setError(reason.message);
      });
    return () => controller.abort();
  }, [token]);
  return { profile, setProfile, error };
}
