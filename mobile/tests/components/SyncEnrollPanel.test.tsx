// @vitest-environment jsdom
//
// The mobile enrolment panel clears the recovery phrase cells on any error
// outcome, including a late refusal after the user switched to password mode.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  outcome: null as null | { state: "error"; kind: string },
  busy: false,
  enroll: vi.fn(),
  reset: vi.fn(),
}));

vi.mock("react-i18next", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-i18next")>();
  return { ...real, useTranslation: () => ({ t: (key: string) => key }) };
});

vi.mock("../../src/lib/sync", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/lib/sync")>();
  return {
    ...real,
    useEnroll: () => ({
      busy: mock.busy,
      outcome: mock.outcome,
      enroll: mock.enroll,
      reset: mock.reset,
    }),
  };
});

vi.mock("../../src/lib/device-name", () => ({
  DEVICE_NAME_MAX_LEN: 40,
  useDeviceNameField: () => ({
    value: "Test Device",
    setValue: () => {},
    suggestion: "Test Device",
    resolved: "Test Device",
  }),
}));

import { SyncEnrollPanel } from "../../src/components/SyncSettingsPanels";

beforeEach(() => {
  mock.outcome = null;
  mock.busy = false;
  mock.enroll.mockReset();
  mock.reset.mockReset().mockImplementation(() => {
    mock.outcome = null;
  });
});

afterEach(cleanup);

describe("SyncEnrollPanel", () => {
  it("clears the recovery cells when a late error lands after switching to password mode", async () => {
    const view = render(<SyncEnrollPanel />);
    const radios = screen.getAllByRole("radio");
    fireEvent.click(radios[1]);
    const cells = screen.getAllByTestId("sync.enroll.phrase-cell");
    expect(cells).toHaveLength(24);
    cells.forEach((cell, index) => {
      fireEvent.change(cell, { target: { value: `word${index + 1}` } });
    });
    fireEvent.change(screen.getByTestId("sync.enroll.account-input"), {
      target: { value: "MY-ABCD-EFGH-JKMN-PQRS-TUVW" },
    });

    fireEvent.click(radios[0]);
    await act(async () => {
      mock.outcome = { state: "error", kind: "BadRequest" };
      view.rerender(<SyncEnrollPanel />);
    });
    expect(screen.getByTestId("sync.enroll.error")).toBeTruthy();

    fireEvent.click(screen.getAllByRole("radio")[1]);
    await waitFor(() => {
      expect(
        screen
          .getAllByTestId("sync.enroll.phrase-cell")
          .every((cell) => (cell as HTMLInputElement).value === ""),
      ).toBe(true);
    });
  });
});
