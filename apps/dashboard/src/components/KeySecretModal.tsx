import { useState } from 'react';
import { Banner, CopyButton, Modal } from './ui';

/**
 * Shows a freshly issued API key exactly once. The secret exists only in this component's props: it is not put
 * in the URL, in storage or in any shared state, and once the user confirms they saved it, it is gone for good.
 * The modal cannot be dismissed by Escape or a click outside: closing is a deliberate act.
 */
export function KeySecretModal({ name, secret, note, onDone }: { name: string; secret: string; note?: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <Modal title="Copy your new API key" onClose={() => undefined} dismissible={false}>
      <div className="modal-body">
        <Banner kind="warn">This is the only time the full key for &ldquo;{name}&rdquo; is shown. GatewayX stores only a hash, so it cannot be recovered. If you lose it, rotate the key.</Banner>
        {note && <p className="muted">{note}</p>}
        <div className="secret-row">
          <code className="secret" data-testid="new-key-secret">
            {secret}
          </code>
          <CopyButton text={secret} />
        </div>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I have copied the key and stored it somewhere safe
        </label>
      </div>
      <div className="modal-actions">
        <button className="btn btn-primary" disabled={!saved} onClick={onDone}>
          Done
        </button>
      </div>
    </Modal>
  );
}
