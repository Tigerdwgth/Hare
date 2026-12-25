import { useEffect, useState } from 'react';
import { readApiObject } from './api-json';
import type { Profile } from './profile';
import { onRelayOpen } from './relay-reconnect';

/** 当前账号的资料。没读到时说明原因，和 relay 连上时再读一次。 */
export function useAccountProfile(token: string) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    let reading = false, readAgain = false;
    function read() {
      reading = true;
      readAgain = false;
      fetch('/api/me', { headers: { Authorization: `Bearer ${token}` }, signal })
        .then(readApiObject<Profile>)
        .then(data => {
          if (signal.aborted) return;
          stop();
          setProfile(data);
          setError(null);
        }, (reason: Error) => {
          if (signal.aborted) return;
          reading = false;
          if (readAgain) read();   // 等回话的时候连上的
          else setError(reason.message);
        });
    }
    const stop = onRelayOpen(() => { if (reading) readAgain = true; else read(); });
    read();
    return () => { stop(); controller.abort(); };
  }, [token]);
  return { profile, setProfile, error };
}
