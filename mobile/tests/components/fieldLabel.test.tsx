// @vitest-environment jsdom
//
// The caption over a field names it (defect K22). `FieldLabel` was a `<div>`, so
// a field that LOOKED labelled — text sitting directly above the box — had no
// accessible name on either client, and a screen reader announced an unlabelled
// edit control. Twenty-nine of the mobile client's forty-one inputs were in that
// state.
//
// The two paths are both pinned here, because the fix is only correct if the old
// one still exists: a caption over a GROUP (`PhraseEntryGrid`'s cells, each named
// on its own) is associated by the caller's `aria-labelledby` and has to stay a
// `<div>`; a caption over ONE control becomes a real `<label for>`.

import { cleanup, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { FieldLabel } from "@myne/field-label";
import { TextField } from "../../src/components/inputs";

describe("FieldLabel (defect K22)", () => {
  it("names the control it points at, as a real label element", () => {
    render(
      <>
        <FieldLabel id="k22-label" htmlFor="k22-field">
          Device name
        </FieldLabel>
        <input id="k22-field" />
      </>,
    );
    const label = screen.getByText("Device name");
    expect(label.tagName).toBe("LABEL");
    expect(label.getAttribute("for")).toBe("k22-field");
    expect(label.getAttribute("id")).toBe("k22-label");
    // The association, not the proximity: this is the query a screen reader
    // makes, and it was the one that came back empty before.
    expect(screen.getByLabelText("Device name").id).toBe("k22-field");
  });

  it("still draws the plain caption a group needs", () => {
    render(
      <>
        <FieldLabel id="k22-group">Recovery phrase</FieldLabel>
        <input id="some-cell" aria-label="Word 1" />
      </>,
    );
    const caption = screen.getByText("Recovery phrase");
    // A `<label>` can only name a labelable element, so a caption over a group of
    // cells is the caller's `aria-labelledby` and nothing here may claim it.
    expect(caption.tagName).toBe("DIV");
    expect(caption.getAttribute("id")).toBe("k22-group");
    expect(caption.getAttribute("for")).toBeNull();
    expect(screen.queryByLabelText("Recovery phrase")).toBeNull();
    expect(screen.getByLabelText("Word 1").id).toBe("some-cell");
  });

  it("gives the shared text field the id its caption points at", () => {
    render(
      <>
        <FieldLabel id="k22-server-label" htmlFor="k22-server">
          Sync server
        </FieldLabel>
        <TextField
          value=""
          onChange={() => {}}
          testId="k22.server"
          id="k22-server"
          describedBy="k22-server-hint"
          label="Sync server"
        />
        <div id="k22-server-hint">The address this identity registers with.</div>
      </>,
    );
    const field = screen.getByLabelText("Sync server");
    expect(field.id).toBe("k22-server");
    expect(field.getAttribute("aria-describedby")).toBe("k22-server-hint");
  });
});
