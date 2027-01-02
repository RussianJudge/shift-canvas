"use client";

import { useId, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Select, TextInput } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";

export const COLOR_TOKENS = ["amber", "teal", "violet", "rose", "blue", "lime", "orange", "slate"];

export function CodeFields() {
  return (
    <>
      <TextInput label="Code" name="code" required maxLength={5} hint="Up to 5 characters" />
      <TextInput label="Label" name="label" required />
      <Select label="Color" name="colorToken" defaultValue="slate">
        {COLOR_TOKENS.map((token) => (
          <option key={token} value={token}>{token}</option>
        ))}
      </Select>
    </>
  );
}

/** Stage a row locally. Only the page's Save button persists the draft. */
export function AddDraftModal({
  title,
  onClose,
  onAdd,
  children,
}: {
  title: string;
  onClose: () => void;
  onAdd: (data: FormData) => string[];
  children: ReactNode;
}) {
  const formId = useId();
  const [issues, setIssues] = useState<string[]>([]);

  return (
    <Modal
      open
      title={title}
      description="Add to the table, then select Save to keep your changes."
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form={formId}>{title}</Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          const errors = onAdd(new FormData(event.currentTarget));
          if (errors.length) setIssues(errors);
          else onClose();
        }}
      >
        <div className="ui-modal-fields">{children}</div>
        {issues.length > 0 ? <p className="ui-field__error" role="alert">{issues.join(". ")}</p> : null}
      </form>
    </Modal>
  );
}
