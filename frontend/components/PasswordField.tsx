"use client";

import { useState } from "react";

export function PasswordField({
  value,
  onChange,
  autoComplete,
  placeholder,
  id,
}: {
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  placeholder?: string;
  id?: string;
}) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="relative mt-1">
      <input
        id={id}
        className="field pr-16"
        type={visible ? "text" : "password"}
        value={value}
        placeholder={placeholder}
        autoComplete={autoComplete}
        onChange={(event) => onChange(event.target.value)}
      />
      <button
        className="absolute inset-y-0 right-2 text-sm text-[var(--teal)]"
        type="button"
        onClick={() => setVisible((current) => !current)}
        aria-pressed={visible}
      >
        {visible ? "Hide" : "Show"}
      </button>
    </div>
  );
}
