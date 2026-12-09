// The sidebar's new-folder dialog.
//
// **A dialog, not a row in the tree.** Creation used to be an inline input drawn
// in the tree at the depth the folder would land at (myne#952), which read as an
// unfinished rename: one editable line inside a tree of fixed rows, in the
// narrowest column of the app, with its own commit rules (Enter commits, Esc
// cancels, a blur commits a half-typed name). The owner asked for the shape a
// creation actually has - "bu folder creation on desktop shouldn't be inline but
// rather a proper modal" - so the field, the place it lands and the buttons are
// one surface that says all three, and the tree is only ever a tree.
//
// The words are the ones the inline row already used (`common.newfolder`, and
// `notes.list.newFolderInPlaceholder` which names the parent), so what changed is
// the container and not the vocabulary.

import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/primitives/Button";
import { Input } from "../../components/primitives/Input";
import { ModalShell } from "../../components/primitives/ModalShell";

export function NewFolderDialog({
  parentPath,
  onCommit,
  onCancel,
}: {
  /** Where the folder lands: `""` is the vault root, anything else is a path. */
  readonly parentPath: string;
  /** The trimmed, non-empty name. Grammar checks stay with the caller, which
   *  owns the tree and the notice a refusal is reported through. */
  readonly onCommit: (name: string) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const titleId = useId();
  const fieldId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const commit = () => {
    const trimmed = name.trim();
    if (trimmed.length > 0) onCommit(trimmed);
    else onCancel();
  };

  return (
    <ModalShell
      open
      width={440}
      title={t("common.newfolder")}
      labelId={titleId}
      onClose={onCancel}
      testId="notes.new-folder-dialog"
      // The field, not the close ×: the dialog exists to take one word, so the
      // caret is already where the typing goes.
      initialFocusRef={inputRef}
    >
      <div className="myne-new-folder">
        <label htmlFor={fieldId} className="myne-new-folder__label">
          {t("common.newfolder")}
        </label>
        <Input
          id={fieldId}
          ref={inputRef}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            }
          }}
          placeholder={
            parentPath === ""
              ? t("common.newfolder")
              : t("notes.list.newFolderInPlaceholder", { path: parentPath })
          }
          data-testid="notes.new-folder-input"
        />
        <div className="myne-new-folder__footer">
          <Button variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={commit} data-testid="notes.new-folder-create">
            {t("common.newfolder")}
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
