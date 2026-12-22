// @vitest-environment jsdom
//
// <CMEditor> forwards local document transactions to `onLocalChanges`, and
// leaves selection-only transactions alone (issue #49 item 4).

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { ChangeSet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { CMEditor } from "../../editor/src/CMEditor";
import { remoteDispatchSpec } from "../../editor/src/live-bridge";
import "./_conformance";

afterEach(cleanup);

describe("CMEditor onLocalChanges", () => {
  it("fires on local doc changes with the base doc and not on selection-only transactions", () => {
    const seen: { changes: ChangeSet; baseText: string }[] = [];
    let view: EditorView | null = null;
    render(
      <CMEditor
        noteId={null}
        value="body"
        onChange={() => {}}
        onLocalChanges={(changes, baseText) => seen.push({ changes, baseText })}
        onReady={(v) => {
          view = v;
        }}
      />,
    );
    if (view === null) throw new Error("onReady should hand back the live view");
    const live = view as EditorView;

    act(() => {
      live.dispatch({ selection: { anchor: 2 } });
    });
    expect(seen).toHaveLength(0);

    act(() => {
      live.dispatch({ changes: { from: 4, to: 4, insert: "!" } });
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.baseText).toBe("body");
    const splices: { from: number; to: number; insert: string }[] = [];
    seen[0]!.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      splices.push({ from: fromA, to: toA, insert: inserted.toString() });
    });
    expect(splices).toEqual([{ from: 4, to: 4, insert: "!" }]);

    act(() => {
      live.dispatch({ changes: { from: 0, to: 0, insert: "X" } });
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.baseText).toBe("body!");
  });
});

describe("CMEditor remote-origin changes", () => {
  it("routes an annotated remote dispatch to onRemoteChange, not onChange/onLocalChanges/onCursorChange", () => {
    const onChange = vi.fn();
    const onLocalChanges = vi.fn();
    const onRemoteChange = vi.fn();
    const onCursorChange = vi.fn();
    let view: EditorView | null = null;
    render(
      <CMEditor
        noteId={null}
        value="body"
        onChange={onChange}
        onLocalChanges={onLocalChanges}
        onRemoteChange={onRemoteChange}
        onCursorChange={onCursorChange}
        onReady={(v) => {
          view = v;
        }}
      />,
    );
    if (view === null) throw new Error("onReady should hand back the live view");
    const live = view as EditorView;
    onChange.mockClear();
    onLocalChanges.mockClear();
    onRemoteChange.mockClear();
    onCursorChange.mockClear();

    act(() => {
      live.dispatch(remoteDispatchSpec(live.state, [{ from: 0, to: 0, insert: "R" }]));
    });
    expect(onRemoteChange).toHaveBeenCalledWith("Rbody");
    expect(onChange).not.toHaveBeenCalled();
    expect(onLocalChanges).not.toHaveBeenCalled();
    expect(onCursorChange).not.toHaveBeenCalled();
  });

  it("falls back to onChange when no onRemoteChange consumer is installed", () => {
    const onChange = vi.fn();
    const onLocalChanges = vi.fn();
    let view: EditorView | null = null;
    render(
      <CMEditor
        noteId={null}
        value="body"
        onChange={onChange}
        onLocalChanges={onLocalChanges}
        onReady={(v) => {
          view = v;
        }}
      />,
    );
    if (view === null) throw new Error("onReady should hand back the live view");
    const live = view as EditorView;
    onChange.mockClear();
    onLocalChanges.mockClear();

    act(() => {
      live.dispatch(remoteDispatchSpec(live.state, [{ from: 0, to: 0, insert: "R" }]));
    });
    expect(onChange).toHaveBeenCalledWith("Rbody");
    expect(onLocalChanges).not.toHaveBeenCalled();
  });
});
