import { getKeybindings, TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";

const OSC133 = "\x1b]133;";
const ZONE_START = `${OSC133}A\x07`;
const ZONE_END = `${OSC133}B\x07${OSC133}C\x07`;
// Only the fork reads this mark, right after the zone start, for its jump to the preceding user prompt.
const FORK_USER_START = `${OSC133}P;pi-user\x07`;

export interface UserMessageZoneMarkers {
  start: string;
  end: string;
}

const NO_MARKERS: UserMessageZoneMarkers = { start: "", end: "" };

let regularModeForwardsMarkers: boolean | undefined;

/**
 * Pi 1.5.0 and later drop OSC 133 markers from each line before regular mode writes it. Earlier releases pass them
 * to the terminal, where Rex and iTerm2 read 133;A as a new shell prompt and stop showing the working status. Pi
 * has no flag for it, so render one marked line through its regular-mode screen and see whether the marker comes out.
 */
function piForwardsMarkersInRegularMode(): boolean {
  if (regularModeForwardsMarkers !== undefined) {
    return regularModeForwardsMarkers;
  }

  let written = "";
  // These are the members the screen uses in every release from Pi 0.85 through 1.7.
  const terminal = {
    columns: 20,
    rows: 4,
    write: (data: string) => {
      written += data;
    },
    hideCursor() {},
  };

  try {
    const screen = new TuiMainScreen(terminal as unknown as Terminal);
    screen.addChild({ render: () => [`${ZONE_START}probe`], invalidate() {} });
    screen.renderNow();
    regularModeForwardsMarkers = written.includes(OSC133);
  } catch {
    // A Pi that this fake terminal cannot drive is newer than the releases that forward the markers.
    regularModeForwardsMarkers = false;
  }

  return regularModeForwardsMarkers;
}

/** The OSC 133 markers for the first and last row of a boxed prompt, or none where Pi would send them to the terminal. */
export function getUserMessageZoneMarkers(): UserMessageZoneMarkers {
  if (Object.hasOwn(getKeybindings().getResolvedBindings(), "tui.altScreen.userPrompt")) {
    return { start: ZONE_START + FORK_USER_START, end: ZONE_END };
  }

  return piForwardsMarkersInRegularMode() ? NO_MARKERS : { start: ZONE_START, end: ZONE_END };
}
