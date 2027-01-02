// @vitest-environment jsdom
//
// The calendar registry settings panel (myne-md/myne#187).
//
// Every write must be one `calendar_settings` entry under the registry key, so this
// drives the real helpers and asserts the setter calls rather than a second copy of
// the parsing rules.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { GROUP_COLOR_PALETTE } from "../../src/notes/graphColorGroups";

const state = vi.hoisted(() => ({ settings: {} as Record<string, string> }));
const setCalendarSetting = vi.hoisted(() => vi.fn());
const calendarNames = vi.hoisted(() => vi.fn());

vi.mock("../../src/hooks/usePrefs", () => ({
  usePrefs: () => ({
    prefs: { calendar_settings: state.settings },
    loaded: true,
  }),
}));
vi.mock("../../src/lib/prefs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/prefs")>()),
  setCalendarSetting: (...args: unknown[]) => setCalendarSetting(...args),
}));
vi.mock("../../src/notes/vaultIndices", () => ({
  vaultIndicesCalendarNames: (...args: unknown[]) => calendarNames(...args),
}));
vi.mock("../../src/notes/indexNonce", () => ({ useIndexNonce: () => 0 }));

import { CalendarSettings } from "../../src/components/settings/CalendarSettings";

function option(testId: string, value: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(
    `[data-testid="${testId}-option"][data-value="${value}"]`,
  );
  if (found === null) throw new Error(`missing option ${testId}=${value}`);
  return found;
}

function renderedRows(): string[] {
  return screen
    .getAllByTestId("settings.calendar.row")
    .map((row) => row.getAttribute("data-calendar") ?? "");
}

beforeEach(() => {
  state.settings = {
    "calendars.Work.colour": "group-1",
    "calendars.Work.order": "1",
    "calendars.Work.timezone": "Europe/Berlin",
    "calendars.Side.colour": "group-2",
    "calendars.Side.order": "2",
    default_timezone: "Europe/Berlin",
  };
  setCalendarSetting.mockReset().mockResolvedValue(undefined);
  calendarNames.mockReset().mockResolvedValue([]);
});

afterEach(cleanup);

describe("the calendar registry", () => {
  it("opens the add-calendar form in a dialog", () => {
    render(<CalendarSettings />);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByTestId("settings.calendar.add-open"));
    expect(screen.getByRole("dialog")).toBe(
      screen.getByTestId("settings.calendar.add-dialog"),
    );
  });

  it("cancels the add-calendar dialog without writing", () => {
    render(<CalendarSettings />);
    fireEvent.click(screen.getByTestId("settings.calendar.add-open"));
    fireEvent.change(screen.getByTestId("settings.calendar.new-name"), {
      target: { value: "Work.2026" },
    });
    fireEvent.click(screen.getByTestId("settings.calendar.add-cancel"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setCalendarSetting).not.toHaveBeenCalled();
  });

  it("creates a new calendar with its colour, zone and the order after the last", async () => {
    render(<CalendarSettings />);
    fireEvent.click(screen.getByTestId("settings.calendar.add-open"));
    fireEvent.change(screen.getByTestId("settings.calendar.new-name"), {
      target: { value: "Work.2026" },
    });
    fireEvent.click(screen.getByTestId("settings.calendar.add"));
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith(
        "calendars.Work.2026.colour",
        GROUP_COLOR_PALETTE[0]!.key,
      ),
    );
    expect(setCalendarSetting).toHaveBeenCalledWith(
      "calendars.Work.2026.timezone",
      "Europe/Berlin",
    );
    expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Work.2026.order", "3");
    expect(setCalendarSetting).not.toHaveBeenCalledWith(
      "calendars.Work.2026.hidden",
      expect.anything(),
    );
  });

  it("refuses a name that is not one legal calendar segment", async () => {
    render(<CalendarSettings />);
    fireEvent.click(screen.getByTestId("settings.calendar.add-open"));
    fireEvent.change(screen.getByTestId("settings.calendar.new-name"), {
      target: { value: "Work/Home" },
    });
    fireEvent.click(screen.getByTestId("settings.calendar.add"));
    await waitFor(() => expect(screen.getByText(/no slash/i)).toBeTruthy());
    expect(
      within(screen.getByTestId("settings.calendar.add-dialog")).getByText(/no slash/i),
    ).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(setCalendarSetting).not.toHaveBeenCalled();
  });

  it("keeps a save failure visible inside the add-calendar dialog", async () => {
    setCalendarSetting.mockRejectedValueOnce(new Error("read-only vault"));
    render(<CalendarSettings />);
    fireEvent.click(screen.getByTestId("settings.calendar.add-open"));
    fireEvent.change(screen.getByTestId("settings.calendar.new-name"), {
      target: { value: "Work.2026" },
    });
    fireEvent.click(screen.getByTestId("settings.calendar.add"));
    await waitFor(() => {
      expect(
        within(screen.getByTestId("settings.calendar.add-dialog")).getByText(
          /could not save that setting/i,
        ),
      ).toBeTruthy();
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("writes colour, hidden, order and zone to the registry keys", async () => {
    render(<CalendarSettings />);

    fireEvent.click(
      document.querySelector<HTMLElement>(
        '[data-calendar="Work"] [data-testid="settings.calendar.swatch-open"]',
      )!,
    );
    await waitFor(() =>
      expect(
        document.querySelector(
          '[data-testid="settings.calendar.swatch"][data-color-key="group-olive"]',
        ),
      ).not.toBeNull(),
    );
    fireEvent.click(
      document.querySelector<HTMLElement>(
        '[data-testid="settings.calendar.swatch"][data-color-key="group-olive"]',
      )!,
    );
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Work.colour", "group-olive"),
    );

    fireEvent.click(screen.getByTestId("settings.calendar.hidden-Work"));
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Work.hidden", "1"),
    );

    fireEvent.click(screen.getByTestId("settings.calendar.down-Work"));
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Side.order", "1"),
    );
    expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Work.order", "2");

    fireEvent.click(screen.getByTestId("settings.calendar.zone-Work"));
    fireEvent.click(option("settings.calendar.zone-Work", "Asia/Tokyo"));
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Work.timezone", "Asia/Tokyo"),
    );
  });

  it("shows a calendar hidden only by the legacy key", async () => {
    state.settings = {
      "hidden.Work": "1",
      "calendars.Work.order": "1",
      default_timezone: "Europe/Berlin",
    };
    render(<CalendarSettings />);
    fireEvent.click(screen.getByTestId("settings.calendar.hidden-Work"));
    await waitFor(() => {
      expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Work.hidden", null);
      expect(setCalendarSetting).toHaveBeenCalledWith("hidden.Work", null);
    });
  });

  it("clears both the registry and the legacy colour when removing one", async () => {
    state.settings = {
      "colours.Work": "group-1",
      "calendars.Work.order": "1",
      default_timezone: "Europe/Berlin",
    };
    render(<CalendarSettings />);
    fireEvent.click(screen.getByTestId("settings.calendar.swatch-remove"));
    await waitFor(() => {
      expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Work.colour", null);
      expect(setCalendarSetting).toHaveBeenCalledWith("colours.Work", null);
    });
  });

  it("lists calendars that exist only on events", async () => {
    state.settings = {};
    calendarNames.mockResolvedValue(["Work", "Hangout", null as unknown as string, ""]);
    render(<CalendarSettings />);
    await waitFor(() => expect(renderedRows()).toEqual(["Hangout", "Work"]));
    expect(
      document.querySelector(
        '[data-testid="settings.calendar.row"][data-calendar="Personal"]',
      ),
    ).toBeNull();
    expect(setCalendarSetting).not.toHaveBeenCalled();
  });

  it("offers event-only calendars in the default-calendar picker", async () => {
    state.settings = {};
    calendarNames.mockResolvedValue(["Work", "Hangout"]);
    render(<CalendarSettings />);
    await waitFor(() => expect(renderedRows()).toContain("Hangout"));
    fireEvent.click(screen.getByTestId("settings.calendar.default-select"));
    expect(option("settings.calendar.default-select", "Work")).toBeTruthy();
    expect(option("settings.calendar.default-select", "Hangout")).toBeTruthy();
  });

  it("writes registry keys from the controls on an event-only row", async () => {
    state.settings = {};
    calendarNames.mockResolvedValue(["Hangout"]);
    render(<CalendarSettings />);
    await waitFor(() => expect(renderedRows()).toEqual(["Hangout"]));

    fireEvent.click(
      document.querySelector<HTMLElement>(
        '[data-calendar="Hangout"] [data-testid="settings.calendar.swatch-open"]',
      )!,
    );
    await waitFor(() =>
      expect(
        document.querySelector(
          '[data-testid="settings.calendar.swatch"][data-color-key="group-olive"]',
        ),
      ).not.toBeNull(),
    );
    fireEvent.click(
      document.querySelector<HTMLElement>(
        '[data-testid="settings.calendar.swatch"][data-color-key="group-olive"]',
      )!,
    );
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith(
        "calendars.Hangout.colour",
        "group-olive",
      ),
    );

    fireEvent.click(screen.getByTestId("settings.calendar.hidden-Hangout"));
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith("calendars.Hangout.hidden", "1"),
    );

    fireEvent.click(screen.getByTestId("settings.calendar.zone-Hangout"));
    fireEvent.click(option("settings.calendar.zone-Hangout", "Asia/Tokyo"));
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith(
        "calendars.Hangout.timezone",
        "Asia/Tokyo",
      ),
    );
  });

  it("refuses an event-only calendar name as already existing", async () => {
    state.settings = {};
    calendarNames.mockResolvedValue(["Hangout"]);
    render(<CalendarSettings />);
    await waitFor(() => expect(renderedRows()).toEqual(["Hangout"]));
    fireEvent.click(screen.getByTestId("settings.calendar.add-open"));
    fireEvent.change(screen.getByTestId("settings.calendar.new-name"), {
      target: { value: "hangout" },
    });
    fireEvent.click(screen.getByTestId("settings.calendar.add"));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("settings.calendar.add-dialog")).getByText(/taken/i),
      ).toBeTruthy(),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(setCalendarSetting).not.toHaveBeenCalled();
  });

  it("keeps the registry rows when the names read is rejected", async () => {
    state.settings = {
      "calendars.Work.colour": "group-1",
      "calendars.Work.order": "1",
      "calendars.Side.colour": "group-2",
      "calendars.Side.order": "2",
    };
    let rejectNames!: (reason: unknown) => void;
    calendarNames.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectNames = reject;
        }),
    );
    render(<CalendarSettings />);
    await waitFor(() => expect(rejectNames).toBeDefined());
    expect(renderedRows()).toEqual(["Work", "Side"]);
    await act(async () => {
      rejectNames(new Error("locked"));
      await Promise.resolve();
    });
    expect(renderedRows()).toEqual(["Work", "Side"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("folds a registry name and an event name into one row", async () => {
    state.settings = {
      "calendars.Work.colour": "group-1",
      "calendars.Work.order": "1",
    };
    let resolveNames!: (value: unknown) => void;
    calendarNames.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNames = resolve;
        }),
    );
    render(<CalendarSettings />);
    await waitFor(() => expect(resolveNames).toBeDefined());
    await act(async () => {
      resolveNames(["work"]);
      await Promise.resolve();
    });
    expect(renderedRows()).toEqual(["Work"]);
  });

  it("writes the default calendar and default zone", async () => {
    render(<CalendarSettings />);

    fireEvent.click(screen.getByTestId("settings.calendar.default-select"));
    fireEvent.click(option("settings.calendar.default-select", "Work"));
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith("default_calendar", "Work"),
    );

    fireEvent.click(screen.getByTestId("settings.calendar.default-zone-select"));
    fireEvent.click(
      option("settings.calendar.default-zone-select", "Asia/Tokyo"),
    );
    await waitFor(() =>
      expect(setCalendarSetting).toHaveBeenCalledWith("default_timezone", "Asia/Tokyo"),
    );
  });
});
