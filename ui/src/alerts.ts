import { useEffect, useRef } from 'react';
import { Client, type Conn, type Runtime, type WaitingCall } from './api';
import type { Updates } from './updates';

declare global {
  interface Window {
    /** The desktop app (desktop/preload.cjs). A page cannot bring a hidden window back, or update the app, by itself. */
    crew?: { show: () => void; updates: Updates };
  }
}

const KEY = 'crew.alerts';
export type AlertState = 'on' | 'off' | 'blocked' | 'unsupported';

/** On this device: on where notifications are allowed (the desktop app allows them), unless the user turned them off. */
export function alertState(): AlertState {
  if (!('Notification' in window) || !window.isSecureContext) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  let off = false;
  try { off = localStorage.getItem(KEY) === 'off'; } catch { /* private mode */ }
  return Notification.permission === 'granted' && !off ? 'on' : 'off';
}

/** Call from a click: browsers only ask the user for permission then. */
export async function setAlerts(on: boolean): Promise<AlertState> {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* private mode */ }
  if (on && Notification.permission === 'default') await Notification.requestPermission();
  return alertState();
}

function notify(call: WaitingCall, runtime: string, onClick: () => void): Notification | null {
  if (alertState() !== 'on') return null;
  try {
    const where = call.title === call.bot ? '' : ` in “${call.title}”`;
    // The tag keeps a second tab, or a reload, from showing the same call twice.
    const n = new Notification(`${call.bot} needs your approval`, { body: `Wants to use ${call.tool}${where} · ${runtime}`, tag: call.id });
    n.onclick = () => {
      window.crew?.show();
      window.focus();
      onClick();
      n.close();
    };
    return n;
  } catch {
    return null; // Chrome on Android has the class, but only lets service workers use it
  }
}

/**
 * Tell the user about calls that wait for approval on any connected runtime, except in the conversation they
 * are looking at. An answer, from here or elsewhere, takes the notification away.
 */
export function useAlerts(rt: Runtime, conns: Conn[], openThread: string | undefined, open: (connId: string, threadId: string) => void) {
  const seen = useRef(new Map<string, { connId: string; note: Notification | null }>());
  const now = useRef({ rt, openThread, open });
  now.current = { rt, openThread, open };

  const update = (conn: Conn, calls: WaitingCall[] | undefined) => {
    if (!calls) return;
    for (const c of calls) {
      if (seen.current.has(c.id)) continue;
      const looking = document.hasFocus() && now.current.rt.conn.id === conn.id && now.current.openThread === c.threadId;
      seen.current.set(c.id, { connId: conn.id, note: looking ? null : notify(c, conn.name, () => now.current.open(conn.id, c.threadId)) });
    }
    for (const [id, s] of seen.current) {
      if (s.connId !== conn.id || calls.some((c) => c.id === id)) continue;
      s.note?.close();
      seen.current.delete(id);
    }
  };

  const active = rt.conn;
  useEffect(() => rt.subscribe((e) => e.type === 'status' && update(active, e.status.approvals)), [rt.subscribe, active.id, active.name]);

  const others = conns.filter((c) => c.id !== active.id);
  useEffect(() => {
    // A runtime that is off is asked less often than the one on screen.
    const stops = others.map((c) => new Client(c).events((e) => e.type === 'status' && update(c, e.status.approvals), undefined, 30_000));
    return () => stops.forEach((stop) => stop());
  }, [JSON.stringify(others)]);
}
