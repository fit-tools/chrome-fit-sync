/**
 * Popup — the only UI, and a pure view.
 *
 * It holds no state of its own beyond what is on screen this second: every render comes from
 * `chrome.storage.local` via the service worker, and a storage change re-renders. That is
 * what lets the user close the popup (which they must, to approve the pairing code in
 * another tab) and come back to a run that kept going without them.
 *
 * The markup follows the Claude Design canvas — a black tray on a dark shell, one orange
 * accent, colour spent only on discipline identity and status. Classes are shared with
 * `popup.css`; the names there are the ones used here.
 */

import {
  DEFAULT_DISCIPLINE,
  DEPTH_DISCIPLINES,
  DISCIPLINE_LABELS,
} from "./lib/fit-import-logic.js";
import {
  DEFAULT_POOL_DISCIPLINE,
  POOL_DISCIPLINES,
  POOL_DISCIPLINE_LABELS,
  needsDiscipline,
} from "./lib/pool-session.js";
import { autoWorkoutName } from "./lib/workout-name.js";
import {
  ITEM_STATE,
  RUN_PHASE,
  itemIsRetaggable,
  itemsInOrder,
  onChange,
} from "./lib/storage.js";
import { itemIsPending, itemNeedsUser } from "./lib/run-progress.js";

const popEl = document.querySelector(".pop");
const viewEl = document.getElementById("view");
const connectionEl = document.getElementById("connection");

/** Ask the service worker to do something, and surface a failure in the error bar. */
async function send(type, payload = {}) {
  const reply = await chrome.runtime.sendMessage({ type, ...payload });
  if (!reply?.ok) throw new Error(reply?.error ?? "Something went wrong");
  return reply.data;
}

/**
 * The error on screen. Popup-local: the tray is rebuilt on every repaint, so an error that
 * lived in the DOM alone would vanish the moment anything else changed.
 */
let errorText = null;

function showError(error) {
  errorText = String(error?.message ?? error);
  void refresh();
}

function clearError() {
  errorText = null;
}

/** Wire a click that runs an async action and reports its failure without dying. */
function onClick(node, action) {
  node.addEventListener("click", async () => {
    clearError();
    node.disabled = true;
    try {
      await action();
    } catch (error) {
      showError(error);
      return;
    } finally {
      node.disabled = false;
    }
    await refresh();
  });
}

function element(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) node.append(child);
  return node;
}

/** One lucide glyph from the sprite in popup.html. */
function icon(name, className = "i") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", className);
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/**
 * A button in the design's vocabulary.
 * @param {{variant?: "pri"|"out"|"soft"|"ghost", small?: boolean, glyph?: string,
 *   disabled?: boolean, className?: string, onPress?: () => unknown}} options
 */
function button(label, { variant = "out", small = false, glyph, disabled, className, onPress } = {}) {
  const node = element("button", {
    type: "button",
    className: ["b", `b-${variant}`, small ? "b-sm" : "", className ?? ""]
      .filter(Boolean)
      .join(" "),
    disabled: Boolean(disabled),
  });
  if (glyph) node.append(icon(glyph));
  node.append(document.createTextNode(label));
  if (onPress) onClick(node, onPress);
  return node;
}

/** @param {"tight"|"grow"|"tight grow"} [modifier] */
function stack(children, modifier) {
  return element("div", { className: modifier ? `stack ${modifier}` : "stack" }, children);
}

/* ------------------------------------------------------------------ *
 * Views
 * ------------------------------------------------------------------ */

function viewFor(state) {
  if (!state.connection) return state.pairing ? "pairing" : "services";
  const phase = state.run?.phase ?? RUN_PHASE.idle;
  if (phase === RUN_PHASE.discovering) return "discovering";
  if (phase === RUN_PHASE.reviewing && state.batch) return "discovery";
  if (phase === RUN_PHASE.uploading) return "progress";
  if (phase === RUN_PHASE.done) return "finished";
  return "ready";
}

function renderServices(state) {
  const rows = element("div");
  for (const provider of state.providers) {
    const available = provider.status === "available";
    const row = element("div", { className: available ? "drow" : "drow off" });

    const badge = available
      ? button("Connect", {
          variant: "pri",
          small: true,
          onPress: () => send("START_PAIRING", { providerId: provider.id }),
        })
      : element("span", { className: "badge", textContent: "Coming soon" });

    const mark = element("span", { className: available ? "ic app" : "ic" });
    if (available) {
      mark.append(element("img", { src: "../icons/icon-128.png", alt: "" }));
    } else {
      mark.textContent = provider.name.slice(0, 2).toUpperCase();
    }

    row.append(
      mark,
      element("span", { className: "bd" }, [
        element("span", { className: "t", textContent: provider.name }),
        element("span", { className: "s", textContent: provider.tagline ?? "Dive log" }),
      ]),
      badge,
    );
    rows.append(row);
  }

  return [
    element("p", { className: "h1", textContent: "Choose where your Garmin dives should go." }),
    element("div", {}, [
      element("div", { className: "lab", style: "margin-bottom:4px" }, [
        element("span", { textContent: "Destination" }),
      ]),
      rows,
    ]),
  ];
}

/**
 * Approval, in one press.
 *
 * The link code is deliberately not on screen. It used to be the hero of this screen —
 * 33px mono, tracked, readable across a desk — because the flow it was drawn for was the
 * watch's: read a code off one device, type it into another. This is a browser extension,
 * and the approval URL the API composes already carries the code, so the button is the whole
 * interaction. Showing the code as well only invited the user to look for somewhere to type
 * it, which is what the first tester did.
 *
 * The code still exists and is still what the worker polls on; it just is not the user's
 * problem.
 */
function renderPairing(state) {
  const { pairing } = state;
  const expired = pairing.expired || Date.now() > pairing.expiresAt;

  if (expired) {
    return [
      element("p", { className: "h1", textContent: "This approval link has expired." }),
      element("div", { className: "bx bx-warn" }, [
        icon("warn"),
        element("span", {
          textContent:
            "Links last about 5 minutes. Take a new one and approve it in the same browser session.",
        }),
      ]),
      stack([
        button("New link", {
          variant: "pri",
          onPress: () => send("START_PAIRING", { providerId: pairing.providerId }),
        }),
        button("Cancel", { variant: "ghost", small: true, onPress: () => send("CANCEL_PAIRING") }),
      ]),
    ];
  }

  const left = Math.max(0, pairing.expiresAt - Date.now());
  const minutes = Math.floor(left / 60000);
  const seconds = Math.floor((left % 60000) / 1000);

  return [
    element("p", { className: "h1", textContent: "Approve this device in the Freediver App." }),
    element("p", {
      className: "sub",
      textContent:
        "The button below opens the Freediver App and links this extension to your account. " +
        "Come back here when it says you are done.",
    }),
    element("div", { className: "meta-line" }, [
      icon("clock"),
      document.createTextNode(`Expires in ${minutes}:${String(seconds).padStart(2, "0")}`),
    ]),
    stack([
      button("Open the Freediver App", {
        variant: "pri",
        glyph: "ext",
        onPress: () => chrome.tabs.create({ url: pairing.redirectUrl }),
      }),
      element("div", { className: "row" }, [
        button("Start over", {
          small: true,
          onPress: () => send("START_PAIRING", { providerId: pairing.providerId }),
        }),
        button("Cancel", { variant: "ghost", small: true, onPress: () => send("CANCEL_PAIRING") }),
      ]),
    ]),
  ];
}

/**
 * How far back the quick buttons look, in days.
 *
 * Days rather than calendar arithmetic on purpose: nobody pressing "1 year" means "the same
 * date last year, unless it was a leap day". These are rough spans and are allowed to be.
 */
const PRESETS = [
  { label: "1 week", days: 7 },
  { label: "1 month", days: 30 },
  { label: "1 year", days: 365 },
  { label: "10 years", days: 3650 },
];

/** How wide the manual range starts out. */
const DEFAULT_RANGE_DAYS = 730;

/** The manual range while the popup is open, so a repaint cannot undo a half-typed date. */
let range = null;

/** `YYYY-MM-DD` in the browser's own calendar — never via toISOString, which is UTC. */
function isoDay(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function daysAgo(days) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return isoDay(date);
}

/**
 * Which `<details>` panels the user has opened. Popup-local, for the same reason the range
 * is: a run repaints several times per session, and a panel that shuts itself under the
 * cursor mid-edit is worse than one that never opened.
 */
const openPanels = new Set();

/** A collapsed panel whose open/closed state survives the repaint. */
function disclosure(id, summary, children) {
  const panel = element("details", { id, className: "disc", open: openPanels.has(id) });
  const head = element("summary", { id: `${id}-summary`, className: "disc-h" }, [
    icon("chev-r"),
    document.createTextNode(summary),
  ]);
  panel.append(head, ...children);
  panel.addEventListener("toggle", () => {
    // Setting `open` on a freshly built element queues a toggle of its own, so an
    // unconditional repaint here would rebuild the panel, which would toggle, forever.
    // Only a change the user made is worth re-rendering for.
    if (panel.open === openPanels.has(id)) return;
    if (panel.open) openPanels.add(id);
    else openPanels.delete(id);
    void refresh();
  });
  return panel;
}

/**
 * How far back to look. Every option is one press.
 *
 * This used to be three radio buttons over two date fields, and on a fresh install the
 * default radio was *disabled* ("Nothing synced yet. Use one of the options below first").
 * The first thing a new user saw was a form with a dead default and no obvious action, which
 * is exactly what they reported: "not sure what I should see or do next."
 *
 * It is now the spans people actually think in, each searching immediately, with an explicit
 * range underneath for the one case the spans do not cover. Nothing here is ever disabled.
 *
 * The spans are open-ended at the near end (from N days ago up to now), so "1 week" cannot
 * miss a dive from this morning. Only the explicit range has an end date, and that end is
 * exclusive — the half-open `[from, to)` window every other layer uses.
 */
function renderReady(state) {
  const nodes = [];
  // Every search on this screen is for the source the toggle shows, and each source keeps
  // its own "synced through" marker.
  const source = state.searchSource === "app" ? "app" : "dives";
  const app = source === "app";
  const syncedThrough = app ? state.syncedThroughApp : state.syncedThrough;
  const discover = (payload) => send("DISCOVER", { ...payload, source });

  nodes.push(sourceToggle(source));

  if (syncedThrough) {
    // The everyday press. Absent on a fresh install, where there is no "new" to speak of —
    // rather than present and dead, which is what it used to be.
    nodes.push(
      stack(
        [
          button(app ? "New sessions" : "New dives", {
            variant: "pri",
            onPress: () => discover({ mode: "lastSync" }),
          }),
          element("p", {
            className: "tiny",
            textContent: `Everything after ${syncedThrough.slice(0, 10)}.`,
          }),
        ],
        "tight",
      ),
    );
  } else {
    nodes.push(element("p", { className: "h1", textContent: "Choose how far back to look." }));
  }

  const spans = element("div", { className: "spans" });
  for (const preset of PRESETS) {
    spans.append(
      button(preset.label, {
        variant: "soft",
        onPress: () => discover({ mode: "since", from: daysAgo(preset.days) }),
      }),
    );
  }

  nodes.push(
    stack(
      [
        element("div", { className: "lab" }, [element("span", { textContent: "Search the last" })]),
        spans,
        ...(syncedThrough
          ? []
          : [
              element("p", {
                className: "tiny",
                textContent: "Each span searches straight away, up to now.",
              }),
            ]),
      ],
      "tight",
    ),
  );

  // The fields are rebuilt on every repaint, so what the user typed has to outlive them —
  // opening the naming panel would otherwise silently put the range back to two years.
  const bounds = range ?? { from: daysAgo(DEFAULT_RANGE_DAYS), to: isoDay(new Date()) };
  const from = element("input", { type: "date", id: "from", className: "inp", value: bounds.from });
  const to = element("input", { type: "date", id: "to", className: "inp", value: bounds.to });
  const remember = () => {
    range = { from: from.value, to: to.value };
  };
  from.addEventListener("change", remember);
  to.addEventListener("change", remember);

  nodes.push(
    stack(
      [
        element("div", { className: "lab" }, [element("span", { textContent: "Or an exact range" })]),
        element("div", { className: "row" }, [from, to]),
        button(app ? "Find sessions" : "Find dives", {
          small: true,
          glyph: "search",
          onPress: () => {
            if (!from.value || !to.value) throw new Error("Pick both dates for a range");
            if (from.value >= to.value) {
              throw new Error("The end date has to be after the start date");
            }
            return discover({ mode: "range", from: from.value, to: to.value });
          },
        }),
        element("p", { className: "tiny", textContent: "End date is exclusive." }),
      ],
      "tight",
    ),
  );

  const language = element("select", { id: "language", className: "sel" });
  for (const option of state.languages) {
    language.append(
      element("option", {
        value: option.code,
        textContent: option.label,
        selected: option.code === state.language,
      }),
    );
  }
  language.addEventListener("change", async () => {
    clearError();
    try {
      await send("SET_LANGUAGE", { language: language.value });
    } catch (error) {
      showError(error);
      return;
    }
    await refresh();
  });

  nodes.push(
    // Behind a disclosure: the default already follows the browser's UI language, so most
    // users never need it, and in front of the button it was one more thing to read past.
    disclosure("naming", "Default workout names", [
      language,
      // Shows the format rather than describing it, so the choice is checkable before a run
      // rather than after a hundred workouts have been named.
      element("p", {
        className: "tiny",
        textContent: `New workouts are named like “${autoWorkoutName({
          deepestDepthM: 42,
          diveCount: 12,
          discipline: DEFAULT_DISCIPLINE,
          language: state.language,
        })}”.`,
      }),
    ]),
  );

  if (state.batch) {
    const summary = summarise(state.batch);
    nodes.push(
      element("p", {
        className: "tiny",
        style: "border-top:1px solid var(--border);padding-top:11px",
        textContent: `Last window: ${summary.done} synced, ${summary.review} to review, ${summary.failed} failed.`,
      }),
    );
  }

  // The only place disconnecting makes sense, and deliberately not in the header: the status
  // chip up there is read far more often than it would ever be pressed.
  nodes.push(
    button("Disconnect", {
      variant: "ghost",
      small: true,
      onPress: () => send("DISCONNECT"),
    }),
  );
  return nodes;
}

/**
 * What the search looks for: Garmin's own freedives, or Freediver app sessions.
 *
 * One at a time because they cost very different amounts. Dives come straight out of
 * Garmin's activity list; an app session can only be told apart from a strength or
 * stretching session by reading each "Other" activity's details, which makes a long window
 * slow. A dive search never pays for that.
 */
function sourceToggle(source) {
  const option = (value, label) => {
    const node = button(label, {
      variant: source === value ? "pri" : "out",
      small: true,
      onPress: () => send("SET_SEARCH_SOURCE", { source: value }),
    });
    node.setAttribute("aria-pressed", String(source === value));
    return node;
  };
  return stack(
    [
      element("div", { className: "lab" }, [element("span", { textContent: "Search for" })]),
      element("div", { className: "seg", role: "group", id: "search-source" }, [
        option("dives", "Garmin dives"),
        option("app", "Freediver app"),
      ]),
      element("p", {
        className: "tiny",
        textContent:
          source === "app"
            ? "Pool sessions recorded with the Freediver watch app. Slower: each “Other” activity in Garmin is checked."
            : "Garmin “Apnea Diving” activities.",
      }),
    ],
    "tight",
  );
}

/**
 * Says plainly when a window's list is not the whole window. A truncated list that looks
 * complete is the worst outcome here — the user would believe a stretch of history was
 * covered when part of it was never even fetched.
 */
function coverageNotes(state) {
  const coverage = state.batch?.coverage;
  if (!coverage) return [];
  const notes = [];
  if (coverage.reachedPageLimit) {
    notes.push(
      `Garmin's activity list ran out before reaching the start of this window (${coverage.scanned} activities read), so older sessions in it are missing. Try a window closer to today.`,
    );
  }
  if (coverage.undated > 0) {
    notes.push(
      `${coverage.undated} session${coverage.undated === 1 ? "" : "s"} had no start time in Garmin's list and could not be placed on a day, so ${coverage.undated === 1 ? "it was" : "they were"} left out. Open ${coverage.undated === 1 ? "it" : "them"} in Garmin Connect to check.`,
    );
  }
  return notes.map((text) =>
    element("div", { className: "bx bx-warn" }, [icon("warn"), element("span", { textContent: text })]),
  );
}

/**
 * The search, in progress.
 *
 * The Cancel button is not a nicety. The search can legitimately sit here for a while —
 * waiting on a Garmin tab, then walking up to sixty pages of activity list — and if the
 * worker is evicted while it does, the stored phase stays `discovering` with nothing left
 * to move it on. Without a way out the popup showed one line of text forever, and the only
 * escape was clearing extension storage by hand from devtools.
 */
function renderDiscovering(state) {
  const app = state?.searchSource === "app";
  return [
    element("div", { className: "pbar ind" }, [element("i")]),
    element("p", {
      className: "h1",
      textContent: app ? "Looking for Freediver app sessions…" : "Looking for freediving sessions…",
    }),
    element("p", {
      className: "note",
      textContent: app
        ? "Each “Other” activity in Garmin is opened to check whether the Freediver app recorded it, so a long window takes a while."
        : "Garmin's list has no date filter, so reaching an older window means reading back through everything more recent. This can take a minute.",
    }),
    button("Cancel", { small: true, onPress: () => send("RESET") }),
  ];
}

/* ---------- the discipline tag and its picker ---------- */

/** Which session's picker is open. Popup-local; nothing about it is worth persisting. */
let openTag = null;

/** A pool session with no discipline yet and no plan to take one from: it has to be asked. */
const PICK_LABEL = { code: "Pick", name: "no discipline recorded", color: "#F59E0B" };
/** A pool session that followed a planned workout: the plan says what it was. */
const PLAN_LABEL = { code: "Plan", name: "from the planned workout", color: "#6B7280" };

function disciplineOf(item) {
  if (item.kind === "pool") {
    return (
      POOL_DISCIPLINE_LABELS[item.discipline] ?? (item.planned ? PLAN_LABEL : PICK_LABEL)
    );
  }
  return DISCIPLINE_LABELS[item.discipline] ?? DISCIPLINE_LABELS[DEFAULT_DISCIPLINE];
}

/** What the picker explains, at the moment it asks. */
function pickerWhy(item) {
  if (item.kind !== "pool") {
    return (
      "Your Garmin does not record which discipline you dived, so every session arrives " +
      "as CWTB. Change it here, or in the Freediver App afterwards."
    );
  }
  if (item.disciplineSource === "file") {
    return "Recorded by the Freediver app on your watch. Change it only if it is wrong.";
  }
  if (item.planned && !item.discipline) {
    return (
      "This session followed a planned workout, so its discipline comes from the plan. " +
      "Pick one only to override it."
    );
  }
  if (item.disciplineSource === "default") {
    return (
      "The Freediver app did not record a discipline for this pool session, so it arrives " +
      "as DYNB. Change it here, or in the Freediver App afterwards."
    );
  }
  return (
    "The Freediver app did not record a discipline for this pool session. Pick the one you " +
    "trained — it is needed before upload."
  );
}

/** The clickable discipline label on a session row. */
function tagFor(item) {
  const shown = disciplineOf(item);
  const retaggable = itemIsRetaggable(item);
  const node = element("button", {
    type: "button",
    id: `tag-${item.activityId}`,
    className: openTag === item.activityId ? "tag open" : "tag",
    style: `--dc:${shown.color}`,
    disabled: !retaggable,
    title: retaggable
      ? `${shown.code} — ${shown.name}. Click to change.`
      : `${shown.code} — already uploaded`,
  });
  node.append(element("i"), document.createTextNode(shown.code));
  if (retaggable) node.append(icon("chev-d"));
  if (retaggable) {
    node.addEventListener("click", () => {
      openTag = openTag === item.activityId ? null : item.activityId;
      void refresh();
    });
  }
  return node;
}

/**
 * The six disciplines, over the row whose tag was pressed.
 *
 * "Apply to all" is here rather than as a separate control because it is the same decision
 * at a different scope: a day that really was all FIM is one press, and a mixed day is one
 * press per session. The old batch-wide picker could only express the first, and forced an
 * answer before anything could be uploaded.
 */
function disciplinePicker(item, batch) {
  const pick = element("div", { className: "pick", id: "discipline-picker" });

  // The "why is it CWT" explanation lives here rather than above the list. On the review
  // screen it was a paragraph everyone read past on their way to the rows; here it arrives
  // at the moment the question is actually being asked, and costs nothing until then. The
  // "click a tag" half is dropped — by this point they have.
  pick.append(element("p", { className: "why", textContent: pickerWhy(item) }));

  // A pool session offers the pool disciplines and a dive the depth ones: the server
  // refuses a discipline outside the upload's own set.
  const pool = item.kind === "pool";
  const choices = pool ? POOL_DISCIPLINES : DEPTH_DISCIPLINES;
  const labels = pool ? POOL_DISCIPLINE_LABELS : DISCIPLINE_LABELS;
  for (const discipline of choices) {
    const meta = labels[discipline];
    const row = element("button", {
      type: "button",
      className: item.discipline === discipline ? "pr on" : "pr",
      style: `--dc:${meta.color}`,
    });
    row.append(
      element("i"),
      element("b", { textContent: meta.code }),
      element("span", { textContent: meta.name }),
    );
    row.addEventListener("click", async () => {
      clearError();
      openTag = null;
      try {
        await send("SET_DISCIPLINE", { activityId: item.activityId, discipline });
      } catch (error) {
        showError(error);
        return;
      }
      await refresh();
    });
    pick.append(row);
  }

  // Nothing to apply until this row has a discipline of its own.
  if (!item.discipline) return pick;

  const count = itemsInOrder(batch).filter(
    (other) => itemIsRetaggable(other) && (other.kind ?? "depth") === (item.kind ?? "depth"),
  ).length;
  const applyAll = element("button", { type: "button", className: "ap" });
  applyAll.append(
    element("span", { className: "cb" }, [icon("check")]),
    document.createTextNode(
      `Apply to all ${count} ${pool ? "pool " : ""}session${count === 1 ? "" : "s"}`,
    ),
  );
  applyAll.addEventListener("click", async () => {
    clearError();
    openTag = null;
    try {
      await send("SET_DISCIPLINE", { discipline: item.discipline, applyToAll: true });
    } catch (error) {
      showError(error);
      return;
    }
    await refresh();
  });
  pick.append(applyAll);
  return pick;
}

/**
 * The found sessions, and what each will be tagged as.
 *
 * The discipline used to be one choice for the whole batch, sitting under the list beside
 * the button — so it read as a filter over the rows above it, and it blocked the upload
 * until answered. It is now on the row it describes, pre-filled, and changeable in place.
 * Nothing here has to be answered before the batch can go up.
 */
function renderDiscovery(state) {
  const items = itemsInOrder(state.batch);
  const kept = items.filter((item) => item.selected);
  // The one question that does block: a pool session the server could not file anywhere.
  const unasked = kept.filter(needsDiscipline);

  const list = element("div", { className: "slist tall", id: "discovery-list" });
  for (const item of items) {
    const box = element("button", {
      type: "button",
      id: `pick-${item.activityId}`,
      className: item.selected ? "cb on" : "cb",
      title: item.selected ? "Skip this session" : "Include this session",
    });
    box.append(icon("check"));
    onClick(box, () =>
      send("SET_SELECTION", { activityId: item.activityId, selected: !item.selected }),
    );

    list.append(
      element("div", { className: item.selected ? "srow" : "srow off" }, [
        box,
        element("span", { className: "nm", textContent: item.name || "Dive" }),
        element("span", { className: "dt", textContent: whenOf(item) }),
        tagFor(item),
      ]),
    );
  }

  // One Garmin activity is one session holding many dives — the workout it becomes is named
  // "42m CWT · 12 dives". The button used to call them dives, which overstated the count by
  // roughly an order of magnitude at the exact moment of deciding whether to press it.
  const upload = button(`Upload ${kept.length} session${kept.length === 1 ? "" : "s"}`, {
    variant: "pri",
    glyph: "up",
    disabled: kept.length === 0 || unasked.length > 0,
    onPress: () => send("START_UPLOAD"),
  });

  const nodes = [
    stack(
      [
        element("p", {
          className: "h1",
          textContent:
            `Found ${items.length} freediving session${items.length === 1 ? "" : "s"} ` +
            (state.batch.to
              ? `in ${state.batch.from?.slice(0, 10)} – ${state.batch.to.slice(0, 10)}`
              : `since ${state.batch.from?.slice(0, 10) ?? "the start"}`) +
            ".",
        }),
        // Says what was left out, now that it is left out upstream. Without this, a diver
        // whose watch auto-logs scuba sees a count far below what Garmin shows them and has
        // no way to tell a deliberate filter from a broken search.
        element("p", {
          className: "tiny",
          textContent:
            state.batch.source === "app"
              ? "Pool sessions recorded with the Freediver watch app. Garmin dives and everything else are left alone."
              : "Only Garmin “Apnea Diving” activities — scuba and pool sessions are left alone.",
        }),
      ],
      "tight",
    ),
    ...coverageNotes(state),
    stack(
      [
        element("div", { className: "lab" }, [
          element("span", { textContent: "Untick anything you do not want" }),
          element("span", { className: "n", textContent: `${kept.length} of ${items.length}` }),
        ]),
        list,
      ],
      "tight grow",
    ),
    stack(
      [
        // A disabled primary button with nothing beside it is a dead end: the first tester
        // read one as a bug rather than as something they had not done yet. Say which.
        ...(kept.length === 0
          ? [
              element("div", { className: "reason" }, [
                icon("alert"),
                document.createTextNode("Tick at least one session to enable upload."),
              ]),
            ]
          : unasked.length > 0
            ? [
                element("div", { className: "reason" }, [
                  icon("alert"),
                  document.createTextNode(
                    `Pick a discipline for ${unasked.length} pool session${unasked.length === 1 ? "" : "s"} — press “Pick” on the row.`,
                  ),
                ]),
              ]
            : []),
        upload,
        button("Discard batch", { variant: "ghost", small: true, onPress: () => send("RESET") }),
      ],
      "tight",
    ),
  ];

  const open = openTag ? state.batch.items?.[openTag] : null;
  if (open && itemIsRetaggable(open)) {
    const scrim = element("div", { className: "scrim" });
    scrim.addEventListener("click", () => {
      openTag = null;
      void refresh();
    });
    nodes.push(scrim, disciplinePicker(open, state.batch));
  }
  return nodes;
}

function renderProgress(state) {
  // Both numbers come from the same set of rows. They used to be drawn from different ones —
  // the total from the queue the run built, the count from "not still `discovered`" over all
  // selected rows — so the bar could show more handled than there were sessions to handle.
  const items = itemsInOrder(state.batch).filter((item) => item.selected);
  const done = items.filter((item) => !itemIsPending(item)).length;
  const stopping = Boolean(state.run?.stopRequested);
  const percent = items.length === 0 ? 0 : Math.round((done / items.length) * 100);

  const nodes = [
    stack(
      [
        element("p", {
          className: "h1",
          textContent: stopping
            ? "Stopping after this session"
            : `${done} of ${items.length} sessions handled`,
        }),
        element("div", { className: stopping ? "pbar hold" : "pbar" }, [
          element("i", { style: `width:${percent}%` }),
        ]),
        ...(stopping
          ? [element("p", { className: "tiny", textContent: `${done} of ${items.length} handled.` })]
          : []),
      ],
      "tight",
    ),
  ];

  nodes.push(
    element("p", {
      className: "note",
      textContent: stopping
        ? "The session in flight is allowed to finish so its upload is not left unlinked."
        : "You can close this popup — the sync keeps running.",
    }),
  );

  // What is being written, while it is being written. A batch that is all one discipline says
  // so; a mixed one says that instead of picking a winner.
  const disciplines = new Set(items.map((item) => item.discipline));
  const tagged = element("div", { className: "lab" }, [
    element("span", { textContent: "Tagged" }),
  ]);
  if (disciplines.size === 1) {
    const meta = DISCIPLINE_LABELS[[...disciplines][0]] ?? DISCIPLINE_LABELS[DEFAULT_DISCIPLINE];
    tagged.append(
      element("span", { className: "dpill", style: `--dc:${meta.color}`, textContent: meta.code }),
    );
  } else {
    tagged.append(element("span", { className: "n", textContent: `${disciplines.size} disciplines` }));
  }

  nodes.push(
    tagged,
    itemList(items),
    button(stopping ? "Stopping…" : "Stop", {
      small: true,
      glyph: stopping ? undefined : "stop",
      disabled: stopping,
      onPress: () => send("STOP_SYNC"),
    }),
  );
  return nodes;
}

function renderFinished(state) {
  const items = itemsInOrder(state.batch);
  const review = items.filter((item) => item.state === ITEM_STATE.needsReview);
  const summary = summarise(state.batch);
  const nodes = [];

  // Only a window covered end to end advances the watermark; anything else keeps the marker
  // where it was, and the next window will cover this ground again.
  const through = state.run?.windowComplete
    ? new Date(state.batch?.to ?? state.batch?.createdAt).toISOString().slice(0, 10)
    : null;
  const clean = review.length === 0 && summary.failed === 0 && !state.run?.stopped;

  if (through && clean) {
    nodes.push(
      element("div", { className: "head-ok" }, [
        icon("ok"),
        element("span", {}, [
          element("p", { className: "h1", textContent: `Complete through ${through}.` }),
          element("p", {
            className: "tiny",
            style: "margin-top:4px",
            textContent: "New dives now start from there.",
          }),
        ]),
      ]),
    );
  } else {
    const waiting = items.filter(itemNeedsUser).length;
    nodes.push(
      stack(
        [
          element("p", {
            className: "h1",
            // Never "finished" when it is not. The headline used to say so while the line
            // directly under it said the opposite.
            textContent: through
              ? `Complete through ${through}.`
              : waiting > 0
                ? `${waiting} session${waiting === 1 ? "" : "s"} still need${waiting === 1 ? "s" : ""} you.`
                : "Window not complete.",
          }),
          element("p", {
            className: "tiny",
            textContent: [
              through
                ? "New dives now start from there."
                : "The window will start here again next time.",
              through && waiting > 0
                ? `${waiting} session${waiting === 1 ? " is" : "s are"} still waiting.`
                : null,
            ]
              .filter(Boolean)
              .join(" "),
          }),
        ],
        "tight",
      ),
    );
  }

  nodes.push(...coverageNotes(state));

  if (state.run?.stopped) {
    nodes.push(
      element("div", { className: "bx bx-warn" }, [
        icon("warn"),
        element("span", {
          textContent:
            "Stopped. The sessions not yet handled are still selected — press Upload again to carry on where it left off.",
        }),
      ]),
    );
  }

  nodes.push(
    element("div", { className: "tallies" }, [
      element("div", {}, [
        element("span", { className: "v ok", textContent: String(summary.done) }),
        element("span", { className: "k", textContent: "synced" }),
      ]),
      element("div", {}, [
        element("span", {
          className: summary.review > 0 ? "v warn" : "v",
          textContent: String(summary.review),
        }),
        element("span", { className: "k", textContent: "to review" }),
      ]),
      element("div", {}, [
        element("span", { className: "v", textContent: String(summary.failed) }),
        element("span", { className: "k", textContent: "failed" }),
      ]),
    ]),
  );

  if (review.length > 0) {
    // Scrolls, and is the only thing on this screen that does — a window can hand back a
    // dozen rows to decide about, and clipping them would put the actions out of reach.
    const queue = element("div", { className: "qlist", id: "review-list" });
    for (const item of review) queue.append(reviewCard(item));
    nodes.push(
      stack(
        [
          element("div", { className: "lab", style: "color:var(--warn)" }, [
            element("span", { textContent: "Needs review" }),
            element("span", { className: "n", textContent: `${review.length} of ${items.length}` }),
          ]),
          queue,
        ],
        "tight grow",
      ),
    );
  } else {
    nodes.push(itemList(items, true));
  }

  const actions = [];
  // The same predicate the run queues from, so the count offered here and the work actually
  // picked up cannot disagree — this used to count only `discovered`, which left a row
  // stranded mid-import by an eviction invisible and unreachable.
  const remaining = items.filter(itemIsPending);
  if (remaining.length > 0) {
    actions.push(
      button(`Upload remaining ${remaining.length}`, {
        variant: "pri",
        glyph: "up",
        onPress: () => send("START_UPLOAD"),
      }),
    );
  }

  const tail = [];
  // Kept separate from carrying on, because the two mean different things: one continues
  // work never started, the other reopens rows the user was already told had failed.
  if (summary.failed > 0) {
    tail.push(
      button(`Retry ${summary.failed} failed`, {
        small: true,
        glyph: "retry",
        onPress: () => send("RETRY_FAILED"),
      }),
    );
  }
  tail.push(
    button("Done", {
      variant: tail.length === 0 && actions.length === 0 ? "pri" : "ghost",
      small: tail.length > 0 || actions.length > 0,
      onPress: () => send("RESET"),
    }),
  );

  nodes.push(
    stack(
      [...actions, tail.length > 1 ? element("div", { className: "row" }, tail) : tail[0]],
      "tight",
    ),
  );
  return nodes;
}

/**
 * One row the run handed back. The reason it is here is always shown: either the day
 * already had a workout (so attaching is the user's call) or something failed in a way
 * that must not be retried blindly.
 */
function reviewCard(item) {
  if (item.kind === "pool") return poolReviewCard(item);
  const card = element("div", { className: "qcard" });
  card.append(
    element("div", {}, [
      element("div", { className: "qt", textContent: item.name || "Dive" }),
      element("div", {
        className: "qm",
        textContent: [item.localDate ?? "unknown date", wallTimeOf(item.startedAtLocal)]
          .filter(Boolean)
          .join(" · "),
      }),
    ]),
  );

  let picker = null;
  if ((item.candidates ?? []).length > 0) {
    // Unlike the discipline tag, this choice lives nowhere but the DOM until Attach is
    // pressed, so a repaint would quietly revert it to the first workout of the day.
    picker = element("select", { id: `target-${item.activityId}`, className: "sel" });
    for (const candidate of item.candidates) {
      picker.append(
        element("option", {
          value: candidate.uuid,
          textContent: `${candidate.name || "Workout"} · ${timeOf(candidate.scheduled_at)}`,
        }),
      );
    }
    card.append(picker);
  }

  // Two buttons on this card can both link, so say which state it is in: the workout exists
  // and only the link is missing, which is why the action is a retry and not a create.
  const linked = Boolean(item.workoutUuid);
  const explain = item.error ?? (linked ? null : `${item.localDate ?? "That day"} already has a workout.`);
  if (linked) {
    card.append(
      element("div", { className: "bx bx-warn", style: "padding:9px 10px" }, [
        icon("warn"),
        element("span", {
          textContent: "A workout was created for this dive but not linked to it.",
        }),
      ]),
    );
  } else if (explain) {
    card.append(element("p", { className: "tiny", textContent: explain }));
  }

  const row = element("div", { className: "row" });
  if (picker) {
    row.append(
      button("Attach", {
        variant: "pri",
        small: true,
        onPress: () =>
          send("RESOLVE_REVIEW", {
            activityId: item.activityId,
            action: "attach",
            workoutUuid: picker.value,
          }),
      }),
    );
  }
  // A dive that already has a workout is not waiting for one to be made — it is waiting for
  // the link to go through. Offering "Create new" here is how a second empty workout got
  // created on a day that already had this dive's own.
  row.append(
    button(linked ? "Retry link" : "Create new", {
      small: true,
      glyph: linked ? "retry" : "plus",
      onPress: () =>
        send("RESOLVE_REVIEW", {
          activityId: item.activityId,
          action: linked ? "attach" : "create",
          workoutUuid: linked ? item.workoutUuid : undefined,
        }),
    }),
    button("Skip", {
      variant: "ghost",
      small: true,
      className: "w",
      onPress: () => send("RESOLVE_REVIEW", { activityId: item.activityId, action: "skip" }),
    }),
  );

  card.append(row);
  return card;
}

/**
 * A Freediver app session the server kept but could not file: neither the file nor a plan
 * said which discipline it was. The answer re-sends the session with it.
 */
function poolReviewCard(item) {
  const card = element("div", { className: "qcard" });
  card.append(
    element("div", {}, [
      element("div", { className: "qt", textContent: item.name || "Pool session" }),
      element("div", {
        className: "qm",
        textContent: [item.localDate ?? null, wallTimeOf(item.startedAtLocal)]
          .filter(Boolean)
          .join(" · "),
      }),
    ]),
  );

  // Lives only in the DOM until Upload is pressed, like the workout picker above.
  const picker = element("select", { id: `discipline-${item.activityId}`, className: "sel" });
  for (const discipline of POOL_DISCIPLINES) {
    const meta = POOL_DISCIPLINE_LABELS[discipline];
    picker.append(
      element("option", {
        value: discipline,
        textContent: `${meta.code} — ${meta.name}`,
        selected: (item.discipline ?? DEFAULT_POOL_DISCIPLINE) === discipline,
      }),
    );
  }
  card.append(
    picker,
    element("p", {
      className: "tiny",
      textContent: item.error ?? "Pick the discipline you trained in this pool session.",
    }),
  );

  card.append(
    element("div", { className: "row" }, [
      button("Upload", {
        variant: "pri",
        small: true,
        glyph: "up",
        onPress: () =>
          send("RESOLVE_REVIEW", {
            activityId: item.activityId,
            action: "pool",
            discipline: picker.value,
          }),
      }),
      button("Skip", {
        variant: "ghost",
        small: true,
        className: "w",
        onPress: () => send("RESOLVE_REVIEW", { activityId: item.activityId, action: "skip" }),
      }),
    ]),
  );
  return card;
}

function itemList(items, tall = false) {
  const list = element("div", {
    className: tall ? "slist tall" : "slist",
    id: "item-list",
  });
  for (const item of items) {
    list.append(
      element("div", { className: "srow" }, [
        element("span", { className: "nm", textContent: item.name || "Dive" }),
        element("span", { className: `st ${statusTone(item)}` }, [
          element("i"),
          document.createTextNode(stateLabel(item)),
        ]),
      ]),
    );
  }
  return list;
}

/* ------------------------------------------------------------------ *
 * Formatting
 * ------------------------------------------------------------------ */

function stateLabel(item) {
  switch (item.state) {
    case ITEM_STATE.discovered:
      return item.selected ? "queued" : "skipped";
    case ITEM_STATE.skipped:
      // The run downloaded it and the file was not the Freediver app's: nothing went up.
      return item.kind === "pool" && item.error ? "not from the app" : "skipped";
    case ITEM_STATE.fetching:
      return "downloading";
    case ITEM_STATE.importing:
      return "uploading";
    case ITEM_STATE.imported:
      return "uploaded";
    case ITEM_STATE.needsReview:
      return "needs review";
    case ITEM_STATE.associating:
      return "linking";
    case ITEM_STATE.done:
      return item.duplicate ? "already there" : "synced";
    case ITEM_STATE.failed:
      return "failed";
    default:
      return item.state;
  }
}

/** Three semantic colours over neutral: synced green, needs review amber, failed red. */
function statusTone(item) {
  switch (item.state) {
    case ITEM_STATE.done:
      return "ok";
    case ITEM_STATE.needsReview:
      return "warn";
    case ITEM_STATE.failed:
      return "bad";
    case ITEM_STATE.discovered:
    case ITEM_STATE.skipped:
      return "queued";
    default:
      return "live";
  }
}

function summarise(batch) {
  const items = itemsInOrder(batch);
  return {
    done: items.filter((item) => item.state === ITEM_STATE.done).length,
    review: items.filter((item) => item.state === ITEM_STATE.needsReview).length,
    failed: items.filter((item) => item.state === ITEM_STATE.failed).length,
  };
}

/** `HH:mm` from a real instant — used for candidate workouts, which carry a zoned time. */
function timeOf(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * `HH:mm` off the dive computer's own clock.
 *
 * Read out of the string rather than through `Date`: Garmin's `startTimeLocal` carries no
 * zone, so parsing it would silently reinterpret the watch's wall time in whatever zone the
 * browser happens to be in — a dive logged at 08:12 in Bohol would read 01:12 at home. The
 * whole codebase treats this field as display-only text, and this keeps that true.
 */
function wallTimeOf(local) {
  return /\d{4}-\d{2}-\d{2}[T ](\d{2}:\d{2})/.exec(String(local ?? ""))?.[1] ?? null;
}

/** What a session row shows for when it happened. */
function whenOf(item) {
  return [item.localDate ?? "no date", wallTimeOf(item.startedAtLocal)].filter(Boolean).join(" ");
}

/* ------------------------------------------------------------------ *
 * Render loop
 * ------------------------------------------------------------------ */

const VIEWS = {
  services: renderServices,
  pairing: renderPairing,
  ready: renderReady,
  discovering: renderDiscovering,
  discovery: renderDiscovery,
  progress: renderProgress,
  finished: renderFinished,
};

function renderConnection(state) {
  const provider = state.connection
    ? state.providers.find((p) => p.id === state.connection.providerId)
    : null;
  connectionEl.className = state.connection ? "acct" : "acct off";
  connectionEl.replaceChildren(
    element("i"),
    document.createTextNode(
      state.connection
        ? (provider?.name ?? state.connection.providerId)
        : state.pairing
          ? "Pairing"
          : "Not connected",
    ),
  );
}

/** The error bar, pinned to the foot of the tray. */
function errorBar() {
  const bar = element("div", { className: "errbar" });
  const dismiss = element("button", { type: "button", className: "x", title: "Dismiss" });
  dismiss.append(icon("x"));
  dismiss.addEventListener("click", () => {
    clearError();
    void refresh();
  });
  bar.append(icon("warn"), element("span", { textContent: errorText }), dismiss);
  return bar;
}

/**
 * Put the open discipline picker under the tag that opened it.
 *
 * Measured rather than computed: the tag's position depends on where the list is scrolled,
 * which is not known until the rows are in the document. Clamped so a picker opened from the
 * last row does not hang off the bottom of the popup.
 */
function placePicker() {
  const pick = document.getElementById("discipline-picker");
  const tag = openTag && document.getElementById(`tag-${openTag}`);
  if (!pick || !tag) return;

  const popRect = popEl.getBoundingClientRect();
  const tagRect = tag.getBoundingClientRect();
  const top = tagRect.bottom - popRect.top + 6;
  const highest = popRect.height - pick.offsetHeight - 10;
  pick.style.top = `${Math.max(10, Math.min(top, highest))}px`;
  pick.style.right = "15px";
}

/**
 * Re-render from storage, keeping the user's place.
 *
 * The view is rebuilt wholesale on every change, and during a run that is several writes
 * per session. Without this, a scrolled list snaps back to the top each time and a focused
 * control loses focus mid-click — the list becomes unusable exactly when there is most to
 * watch. Anything scrollable carries an id ending in `-list`, and rows carry stable ids, so
 * both can be restored by identity rather than by position.
 */
async function refresh() {
  let state;
  try {
    state = await send("GET_STATE");
  } catch (error) {
    errorText = String(error?.message ?? error);
    viewEl.replaceChildren(errorBar());
    return;
  }

  // Before the render, not after: a run's error has to appear in the same paint that shows
  // the rows it belongs to, or the user sees a failed row with nothing explaining it until
  // the next storage write happens along.
  if (state.run?.error) errorText = state.run.error;

  const scrollTops = new Map();
  for (const el of viewEl.querySelectorAll("[id$='-list']")) scrollTops.set(el.id, el.scrollTop);
  const focusedId = document.activeElement?.id || null;

  // Review targets are the one control whose value is not held in storage — it exists only
  // in the DOM until Attach is pressed — so it has to be carried across the rebuild by hand.
  const picked = new Map();
  for (const el of viewEl.querySelectorAll("select[id^='target-']")) picked.set(el.id, el.value);

  renderConnection(state);
  viewEl.replaceChildren(...VIEWS[viewFor(state)](state));
  if (errorText) viewEl.append(errorBar());

  for (const [id, value] of picked) {
    const el = document.getElementById(id);
    // Only if that workout is still on offer — the day's candidates may have changed.
    if (el && [...el.options].some((option) => option.value === value)) el.value = value;
  }

  // Focus first: focusing an element can scroll its container, so the scroll restore has
  // to come after it or it would be undone.
  if (focusedId) document.getElementById(focusedId)?.focus({ preventScroll: true });
  for (const el of viewEl.querySelectorAll("[id$='-list']")) {
    const top = scrollTops.get(el.id);
    if (top !== undefined) el.scrollTop = top;
  }

  placePicker();
}

// Escape closes the picker before anything else looks at it.
addEventListener("keydown", (event) => {
  if (event.key === "Escape" && openTag) {
    openTag = null;
    void refresh();
  }
});

// A run writes storage several times per activity; coalesce those into one repaint so the
// list is not rebuilt from under the user's cursor mid-scroll.
let repaint = null;
onChange(() => {
  clearTimeout(repaint);
  repaint = setTimeout(() => refresh().catch(showError), 120);
});

refresh().catch(showError);
