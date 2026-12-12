import React from 'react';

export type LiveViewProps = {
  status?: 'available' | 'unavailable' | 'blocked-external';
  reason?: string;
  onRebind?: () => void;
};

/** CUA preview is opt-in; unavailable states never attempt capture or input. */
export function LiveView({ status = 'unavailable', reason = 'client-window-unavailable', onRebind }: LiveViewProps) {
  const unavailable = status !== 'available';
  return <section aria-label="Live client window" data-cua-state={status}>
    <h2>Client window</h2>
    {unavailable ? <>
      <p>{status === 'blocked-external' ? 'Unavailable outside Windows.' : 'No verified client window is bound.'}</p>
      <small>{reason}</small>
      {onRebind && <button type="button" onClick={onRebind}>Rebind window</button>}
    </> : <p>Live view is available only while the verified window remains focused.</p>}
  </section>;
}
