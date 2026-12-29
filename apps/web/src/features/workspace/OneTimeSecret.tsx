import { useState } from "react";

/** Shows a credential the server returns once. It lives only in component state until dismissed. */
export function OneTimeSecret({
  id,
  label,
  value,
  onDismiss,
}: {
  id: string;
  label: string;
  value: string;
  onDismiss: () => void;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  return (
    <div className="ws-secret">
      <label htmlFor={id}>{label}</label>
      <div className="ws-secret-row">
        <input
          id={id}
          readOnly
          value={value}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={`${id}-help`}
          onFocus={(event) => event.currentTarget.select()}
        />
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopyStatus("Copied.");
            } catch {
              setCopyStatus("Copying was blocked. Select the value and copy it manually.");
            }
          }}
        >
          Copy
        </button>
        <button type="button" className="quiet" onClick={onDismiss}>
          Done
        </button>
      </div>
      <p id={`${id}-help`} className="field-help">
        Copy this now. It cannot be shown again.
      </p>
      <p className="field-help" role="status">
        {copyStatus}
      </p>
    </div>
  );
}
