// @vitest-environment jsdom
//
// Device enrolment phrase entry: a rejected phrase must not stay mounted in the
// 24 cells after the failure, while the error banner stays visible.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const invoke = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("../../src/i18n", () => ({
  default: { t: (key: string) => key },
}));

vi.mock("../../src/platform/core", () => ({ invoke }));

vi.mock("../../src/lib/device-name", () => ({
  DEVICE_NAME_MAX_LEN: 40,
  useDeviceNameField: () => ({
    value: "Test Device",
    setValue: () => {},
    suggestion: "Test Device",
    resolved: "Test Device",
  }),
}));

import { EnrollDeviceForm } from "../../src/components/sync/EnrollDeviceForm";
import { PHRASE_CELL_COUNT } from "../../src/components/PhraseEntryGrid";

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("EnrollDeviceForm", () => {
  it("clears the phrase cells on a refused enrolment while keeping the error", async () => {
    invoke.mockImplementation((cmd: string) => {
      if (cmd === "plugin:sync|sync_enroll") {
        return Promise.reject({ kind: "BadRequest" });
      }
      return Promise.resolve(undefined);
    });
    render(<EnrollDeviceForm />);
    fireEvent.click(screen.getByTestId("sync.enroll.mode-recovery"));
    const cells = screen.getAllByTestId("sync.enroll.phrase-cell");
    expect(cells).toHaveLength(PHRASE_CELL_COUNT);
    cells.forEach((cell, index) => {
      fireEvent.change(cell, { target: { value: `word${index + 1}` } });
    });
    fireEvent.change(screen.getByTestId("sync.enroll.account-input"), {
      target: { value: "MY-ABCD-EFGH-JKMN-PQRS-TUVW" },
    });
    fireEvent.click(screen.getByTestId("sync.enroll.submit"));

    expect(await screen.findByTestId("sync.enroll.error")).toBeTruthy();
    await waitFor(() => {
      expect(
        screen
          .getAllByTestId("sync.enroll.phrase-cell")
          .every((cell) => (cell as HTMLInputElement).value === ""),
      ).toBe(true);
    });
    expect(screen.getByTestId("sync.enroll.error")).toBeTruthy();
  });

  it("clears the recovery cells when the mode switches away during a failed enrolment", async () => {
    let rejectEnroll!: (err: unknown) => void;
    invoke.mockImplementation((cmd: string) => {
      if (cmd === "plugin:sync|sync_enroll") {
        return new Promise((_, reject) => {
          rejectEnroll = reject;
        });
      }
      return Promise.resolve(undefined);
    });
    render(<EnrollDeviceForm />);
    fireEvent.click(screen.getByTestId("sync.enroll.mode-recovery"));
    const cells = screen.getAllByTestId("sync.enroll.phrase-cell");
    cells.forEach((cell, index) => {
      fireEvent.change(cell, { target: { value: `word${index + 1}` } });
    });
    fireEvent.change(screen.getByTestId("sync.enroll.account-input"), {
      target: { value: "MY-ABCD-EFGH-JKMN-PQRS-TUVW" },
    });
    fireEvent.click(screen.getByTestId("sync.enroll.submit"));
    fireEvent.click(screen.getByTestId("sync.enroll.mode-password"));

    await act(async () => {
      rejectEnroll({ kind: "BadRequest" });
    });
    expect(await screen.findByTestId("sync.enroll.error")).toBeTruthy();
    fireEvent.click(screen.getByTestId("sync.enroll.mode-recovery"));
    await waitFor(() => {
      expect(
        screen
          .getAllByTestId("sync.enroll.phrase-cell")
          .every((cell) => (cell as HTMLInputElement).value === ""),
      ).toBe(true);
    });
  });
});
