/**
 * Popup — the only UI, and a pure view.
 *
 * It holds no state of its own: every render comes from `chrome.storage.local` via the
 * service worker, and a storage change re-renders. That is what lets the user close the
 * popup (which they must, to approve the pairing code in another tab) and come back to a
 * run that kept going without them.
 */

import { DEPTH_DISCIPLINES, DISCIPLINE_LABELS } from "./lib/fit-import-logic.js";
import { autoWorkoutName } from "./lib/workout-name.js";
import { ITEM_STATE, RUN_PHASE, itemsInOrder, onChange } from "./lib/storage.js";
import { itemIsPending, itemNeedsUser } from "./lib/run-progress.js";

const viewEl = document.getElementById("view");
const connectionEl = document.getElementById("connection");
const errorEl = document.getElementById("error");

/** Ask the service worker to do something, and surface a failure in the error bar. */
async function send(type, payload = {}) {
  const reply = await chrome.runtime.sendMessage({ type, ...payload });
  if (!reply?.ok) throw new Error(reply?.error ?? "Something went wrong");
  return reply.data;
}

function showError(error) {
  errorEl.textContent = String(error?.message ?? error);
  errorEl.hidden = false;
}

function clearError() {
  errorEl.hidden = true;
}

/** Wire a click that runs an async action and reports its failure without dying. */
function onClick(element, action) {
  element.addEventListener("click", async () => {
    clearError();
    element.disabled = true;
    try {
      await action();
    } catch (error) {
      showError(error);
    } finally {
      element.disabled = false;
    }
    await refresh();
  });
}

function element(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) node.append(child);
  return node;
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
  const list = element("div");
  for (const provider of state.providers) {
    const available = provider.status === "available";
    const button = element("button", {
      className: available ? "primary" : "",
      textContent: available ? "Connect" : "Coming soon",
      disabled: !available,
    });
    if (available) onClick(button, () => send("START_PAIRING", { providerId: provider.id }));
    list.append(
      element("div", { className: "service" }, [
        element("span", { textContent: provider.name }),
        button,
      ]),
    );
  }
  return [
    element("p", {
      className: "muted",
      textContent: "Choose where your Garmin dives should go.",
    }),
    list,
  ];
}

function renderPairing(state) {
  const { pairing } = state;
  const expired = pairing.expired || Date.now() > pairing.expiresAt;

  const nodes = [
    element("p", { textContent: "Approve this device in your account:" }),
    element("div", { className: "code", textContent: pairing.linkCode }),
  ];

  if (expired) {
    nodes.push(
      element("p", { className: "muted", textContent: "This code has expired." }),
    );
  } else {
    const minutes = Math.max(0, Math.round((pairing.expiresAt - Date.now()) / 60000));
    nodes.push(
      element("p", {
        className: "muted",
        textContent: `Open the approval page and confirm. Expires in about ${minutes} min.`,
      }),
    );
  }

  const open = element("button", { className: "primary", textContent: "Open approval page" });
  onClick(open, () => chrome.tabs.create({ url: pairing.redirectUrl }));

  const again = element("button", { textContent: expired ? "New code" : "Start over" });
  onClick(again, () => send("START_PAIRING", { providerId: pairing.providerId }));

  const cancel = element("button", { className: "link", textContent: "Cancel" });
  onClick(cancel, () => send("CANCEL_PAIRING"));

  nodes.push(element("div", { className: "actions" }, expired ? [again, cancel] : [open, again]));
  if (!expired) nodes.push(element("div", { className: "actions" }, [cancel]));
  return nodes;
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
 * Which `<details>` panels the user has opened. Popup-local.
 *
 * Held out here rather than snapshotted in `refresh()` because a run repaints several times
 * per session, and a panel that closes itself under the cursor mid-edit is worse than one
 * that never opened.
 */
const openPanels = new Set();

/** A collapsed panel whose open/closed state survives the repaint. */
function disclosure(id, summary, children) {
  const panel = element("details", { id, open: openPanels.has(id) }, [
    // Carries an id so the repaint can put focus back on it, the way it does for every other
    // control — otherwise opening the panel by keyboard loses the caret.
    element("summary", { id: `${id}-summary`, textContent: summary }),
    ...children,
  ]);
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
 * It is now the spans people actually think in — a week, a month, a year, everything — each
 * a button that searches immediately, with an explicit range underneath for the one case the
 * spans do not cover. Nothing here is ever disabled.
 *
 * The spans are open-ended at the near end (from N days ago up to now), so "1 week" cannot
 * miss a dive from this morning. Only the explicit range has an end date, and that end is
 * exclusive — the half-open `[from, to)` window every other layer uses.
 *
 * No option caps the result: whatever the span holds is what gets synced.
 */
function renderReady(state) {
  const nodes = [];

  if (state.syncedThrough) {
    // The everyday press. Absent on a fresh install, where there is no "new" to speak of —
    // rather than present and dead, which is what it used to be.
    const findNew = element("button", { className: "primary", textContent: "New dives" });
    onClick(findNew, () => send("DISCOVER", { mode: "lastSync" }));
    nodes.push(
      element("div", { className: "actions" }, [findNew]),
      element("p", {
        className: "hint",
        textContent: `Everything after ${state.syncedThrough.slice(0, 10)}.`,
      }),
    );
  }

  const presets = element("div", { className: "presets" });
  for (const preset of PRESETS) {
    const button = element("button", { textContent: preset.label });
    onClick(button, () => send("DISCOVER", { mode: "since", from: daysAgo(preset.days) }));
    presets.append(button);
  }
  nodes.push(
    element("p", { className: "label", textContent: "Search the last" }),
    presets,
  );

  // The fields are rebuilt on every repaint, so what the user typed has to outlive them —
  // opening the naming panel would otherwise silently put the range back to two years.
  const bounds = range ?? { from: daysAgo(DEFAULT_RANGE_DAYS), to: isoDay(new Date()) };
  const from = element("input", { type: "date", id: "from", value: bounds.from });
  const to = element("input", { type: "date", id: "to", value: bounds.to });
  const remember = () => {
    range = { from: from.value, to: to.value };
  };
  from.addEventListener("change", remember);
  to.addEventListener("change", remember);

  const find = element("button", { textContent: "Find dives" });
  onClick(find, () => {
    if (!from.value || !to.value) throw new Error("Pick both dates for a range");
    if (from.value >= to.value) throw new Error("The end date has to be after the start date");
    return send("DISCOVER", { mode: "range", from: from.value, to: to.value });
  });

  nodes.push(
    element("p", { className: "label", textContent: "Or an exact range" }),
    element("div", { className: "row" }, [
      element("label", { htmlFor: "from", textContent: "From" }),
      from,
      element("label", { htmlFor: "to", textContent: "to" }),
      to,
    ]),
    element("div", { className: "actions" }, [find]),
  );

  const language = element("select", { id: "language" });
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
    }
    await refresh();
  });

  nodes.push(
    // Behind a disclosure: the default already follows the browser's UI language, so most
    // users never need it, and in front of the button it was one more thing to read past.
    disclosure("naming", "Workout names", [
      element("div", { className: "row indent" }, [
        element("label", { htmlFor: "language", textContent: "Language" }),
        language,
      ]),
      // Shows the format rather than describing it, so the choice is checkable before a run
      // rather than after a hundred workouts have been named.
      element("p", {
        className: "hint",
        textContent: `New workouts are named like "${autoWorkoutName({
          deepestDepthM: 42,
          diveCount: 12,
          discipline: "constant_weight",
          language: state.language,
        })}"`,
      }),
    ]),
  );

  if (state.batch) {
    const summary = summarise(state.batch);
    nodes.push(
      element("p", {
        className: "muted",
        textContent: `Last window: ${summary.done} synced, ${summary.review} to review, ${summary.failed} failed.`,
      }),
    );
  }
  return nodes;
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
  return notes.map((text) => element("p", { className: "warn", textContent: text }));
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
function renderDiscovering() {
  const cancel = element("button", { textContent: "Cancel" });
  onClick(cancel, () => send("RESET"));

  return [
    element("p", { textContent: "Looking for freediving sessions…" }),
    element("p", {
      className: "muted",
      textContent:
        "Garmin's list has no date filter, so reaching an older window means reading back through everything more recent. This can take a minute.",
    }),
    element("div", { className: "actions" }, [cancel]),
  ];
}

/**
 * The found sessions, and the one question that has to be answered before they can go up.
 *
 * Order matters here and it used to be wrong. The discipline picker sat under the list, right
 * above the button, next to a list whose every row showed a raw Garmin type key — so it read
 * as a filter over those keys ("show me only the CWT ones") rather than as a label being
 * applied to all of them. It now comes first, phrased as a question, with the two things the
 * user cannot otherwise know: why it is being asked, and that it is not final.
 */
function renderDiscovery(state) {
  const items = itemsInOrder(state.batch);
  const kept = items.filter((item) => item.selected);

  const list = element("div", { className: "list", id: "discovery-list" });
  for (const item of items) {
    const checkbox = element("input", {
      type: "checkbox",
      // Stable across re-renders so focus survives the repaint the tick itself triggers.
      id: `pick-${item.activityId}`,
      checked: item.selected,
    });
    checkbox.addEventListener("change", async () => {
      clearError();
      try {
        await send("SET_SELECTION", {
          activityId: item.activityId,
          selected: checkbox.checked,
        });
      } catch (error) {
        showError(error);
      }
      await refresh();
    });

    list.append(
      element("div", { className: "item" }, [
        checkbox,
        element("span", { className: "meta" }, [
          element("span", { className: "title", textContent: item.name || "Dive" }),
          // No type key: every row here is an apnea dive now that the search is an exact
          // allowlist, so printing it added nothing — and it was what made the discipline
          // picker below look like a filter over those values.
          element("span", {
            className: "sub",
            textContent: item.localDate ?? "unknown date",
          }),
        ]),
      ]),
    );
  }

  const picker = element("select", { id: "discipline" });
  picker.append(element("option", { value: "", textContent: "Pick a discipline…" }));
  for (const discipline of DEPTH_DISCIPLINES) {
    picker.append(
      element("option", {
        value: discipline,
        textContent: DISCIPLINE_LABELS[discipline],
        selected: state.batch.discipline === discipline,
      }),
    );
  }
  picker.addEventListener("change", async () => {
    clearError();
    try {
      await send("SET_DISCIPLINE", { discipline: picker.value || null });
    } catch (error) {
      showError(error);
    }
    await refresh();
  });

  // One Garmin activity is one session holding many dives — the workout it becomes is named
  // "42m CWT · 12 dives". The button used to call them dives, which overstated the count by
  // roughly an order of magnitude at the exact moment the user was deciding whether to press it.
  const upload = element("button", {
    className: "primary",
    textContent: `Upload ${kept.length} session${kept.length === 1 ? "" : "s"}`,
    disabled: kept.length === 0 || !state.batch.discipline,
  });
  onClick(upload, () => send("START_UPLOAD"));

  const discard = element("button", { className: "link", textContent: "Discard batch" });
  onClick(discard, () => send("RESET"));

  // A disabled primary button with nothing next to it is a dead end: the first tester read it
  // as a bug rather than as a question they had not answered yet. Say which one.
  const blocker =
    kept.length === 0
      ? "Tick at least one session to upload."
      : !state.batch.discipline
        ? "Pick a discipline above to enable upload."
        : null;

  return [
    element("p", {
      textContent:
        `Found ${items.length} freediving session${items.length === 1 ? "" : "s"} ` +
        (state.batch.to
          ? `in ${state.batch.from?.slice(0, 10)} – ${state.batch.to.slice(0, 10)}`
          : `since ${state.batch.from?.slice(0, 10) ?? "the start"}`) +
        ".",
    }),
    // Says what was left out, now that it is left out upstream. Without this, a diver whose
    // watch auto-logs scuba sees a count far below what Garmin shows them and has no way to
    // tell a deliberate filter from a broken search.
    element("p", {
      className: "muted",
      textContent:
        'Only Garmin "Apnea Diving" activities are imported — pool and scuba sessions are left alone.',
    }),
    ...coverageNotes(state),
    element("div", { className: "ask" }, [
      element("div", { className: "row" }, [
        element("label", { htmlFor: "discipline", textContent: "How did you dive?" }),
        picker,
      ]),
      element("p", {
        className: "hint",
        textContent:
          "Your Garmin does not record which freediving discipline you did, so every session " +
          "below is tagged with this one. You can change it per workout in freediver.club " +
          "afterwards.",
      }),
    ]),
    element("p", { className: "muted", textContent: "Untick anything you do not want." }),
    list,
    // Above the actions, not below them. The popup is within a few pixels of Chrome's 600px
    // ceiling on this screen, and the whole point of this line is that it is seen without
    // scrolling — under the button it would be the first thing to fall off.
    ...(blocker ? [element("p", { className: "hint", textContent: blocker })] : []),
    element("div", { className: "actions" }, [upload, discard]),
  ];
}

function renderProgress(state) {
  // Both numbers come from the same set of rows. They used to be drawn from different ones —
  // the total from the queue the run built, the count from "not still `discovered`" over all
  // selected rows — so the bar could show more handled than there were dives to handle.
  const items = itemsInOrder(state.batch).filter((item) => item.selected);
  const done = items.filter((item) => !itemIsPending(item)).length;
  const stopping = Boolean(state.run?.stopRequested);

  const stop = element("button", {
    textContent: stopping ? "Stopping…" : "Stop",
    disabled: stopping,
  });
  onClick(stop, () => send("STOP_SYNC"));

  return [
    element("p", {
      textContent: stopping
        ? `Stopping after this session — ${done} of ${items.length} handled.`
        : `Uploading ${done} of ${items.length}…`,
    }),
    element("progress", { max: items.length, value: done }),
    element("p", {
      className: "muted",
      textContent: stopping
        ? "The session in flight is allowed to finish so its upload is not left unlinked."
        : "You can close this popup — the sync keeps running.",
    }),
    element("div", { className: "actions" }, [stop]),
    itemList(items),
  ];
}

function renderFinished(state) {
  const items = itemsInOrder(state.batch);
  const review = items.filter((item) => item.state === ITEM_STATE.needsReview);
  const summary = summarise(state.batch);

  const nodes = [
    element("p", {
      textContent: `${summary.done} synced · ${summary.review} to review · ${summary.failed} failed`,
    }),
    ...coverageNotes(state),
  ];

  if (state.run?.stopped) {
    nodes.push(
      element("p", {
        className: "warn",
        textContent:
          "Stopped. The sessions not yet handled are still selected — press Upload again to carry on where it left off.",
      }),
    );
  }

  // Only a window covered end to end advances the backfill; anything else keeps the marker
  // where it was, and the next window will cover this ground again.
  if (state.run?.windowComplete) {
    const through = (state.batch?.to ?? state.batch?.createdAt)
      ? new Date(state.batch.to ?? state.batch.createdAt).toISOString().slice(0, 10)
      : null;
    nodes.push(
      element("p", {
        className: "muted",
        textContent: `Complete through ${through}. "New dives only" now starts from there.`,
      }),
    );
  } else if (items.some(itemNeedsUser)) {
    nodes.push(
      element("p", {
        className: "warn",
        textContent: "This window is not finished, so the next one will start here again.",
      }),
    );
  }

  if (review.length > 0) {
    nodes.push(element("h2", { textContent: "Needs your decision" }));
    const list = element("div", { className: "list", id: "review-list" });
    for (const item of review) list.append(reviewRow(item, state));
    nodes.push(list);
  }

  nodes.push(element("h2", { textContent: "All sessions" }), itemList(items));

  const actions = [];
  // The same predicate the run queues from, so the count offered here and the work actually
  // picked up cannot disagree — this used to count only `discovered`, which left a row
  // stranded mid-import by an eviction invisible and unreachable.
  const remaining = items.filter(itemIsPending);
  if (remaining.length > 0) {
    const carryOn = element("button", {
      className: "primary",
      textContent: `Upload remaining ${remaining.length}`,
    });
    onClick(carryOn, () => send("START_UPLOAD"));
    actions.push(carryOn);
  }

  // Kept separate from carrying on, because the two mean different things: one continues
  // work never started, the other reopens rows the user was already told had failed.
  if (summary.failed > 0) {
    const retry = element("button", {
      className: remaining.length > 0 ? "" : "primary",
      textContent: `Retry ${summary.failed} failed`,
    });
    onClick(retry, () => send("RETRY_FAILED"));
    actions.push(retry);
  }

  const reset = element("button", { textContent: "Done" });
  onClick(reset, () => send("RESET"));
  actions.push(reset);

  nodes.push(element("div", { className: "actions" }, actions));
  return nodes;
}

/**
 * One row the run handed back. The reason it is here is always shown: either the day
 * already had a workout (so attaching is the user's call) or something failed in a way
 * that must not be retried blindly.
 */
function reviewRow(item, state) {
  const nodes = [
    element("span", { className: "title", textContent: item.name || "Dive" }),
    element("span", {
      className: "sub",
      textContent:
        item.error ?? `${item.localDate ?? "unknown date"} already has a workout`,
    }),
  ];

  // Two buttons on this row can both link, so say which state it is in: the workout exists
  // and only the link is missing, which is why the action is a retry and not a create.
  if (item.workoutUuid) {
    nodes.push(
      element("span", {
        className: "sub",
        textContent: "A workout was created for this dive but not linked to it.",
      }),
    );
  }

  const actions = element("div", { className: "actions" });

  if ((item.candidates ?? []).length > 0) {
    // Unlike the discipline picker, this choice lives nowhere but the DOM until Attach is
    // pressed, so a repaint would quietly revert it to the first workout of the day.
    const picker = element("select", { id: `target-${item.activityId}` });
    for (const candidate of item.candidates) {
      picker.append(
        element("option", {
          value: candidate.uuid,
          textContent: `${candidate.name || "Workout"} · ${timeOf(candidate.scheduled_at)}`,
        }),
      );
    }
    const attach = element("button", { className: "primary", textContent: "Attach" });
    onClick(attach, () =>
      send("RESOLVE_REVIEW", {
        activityId: item.activityId,
        action: "attach",
        workoutUuid: picker.value,
        discipline: state.batch.discipline,
      }),
    );
    nodes.push(picker);
    actions.append(attach);
  }

  // A dive that already has a workout is not waiting for one to be made — it is waiting for
  // the link to go through. Offering "New workout" here is how a second empty workout got
  // created on a day that already had this dive's own.
  const linked = Boolean(item.workoutUuid);
  const create = element("button", { textContent: linked ? "Retry link" : "New workout" });
  onClick(create, () =>
    send("RESOLVE_REVIEW", {
      activityId: item.activityId,
      action: linked ? "attach" : "create",
      workoutUuid: linked ? item.workoutUuid : undefined,
      discipline: state.batch.discipline,
    }),
  );

  const skip = element("button", { className: "link", textContent: "Skip" });
  onClick(skip, () =>
    send("RESOLVE_REVIEW", { activityId: item.activityId, action: "skip" }),
  );

  actions.append(create, skip);
  nodes.push(actions);
  return element("div", { className: "review" }, nodes);
}

function itemList(items) {
  const list = element("div", { className: "list", id: "item-list" });
  for (const item of items) {
    list.append(
      element("div", { className: "item" }, [
        element("span", { className: "meta" }, [
          element("span", { className: "title", textContent: item.name || "Dive" }),
          element("span", {
            className: "sub",
            textContent: [
              item.localDate ?? "unknown date",
              item.diveCount != null ? `${item.diveCount} dives` : null,
              item.error,
            ]
              .filter(Boolean)
              .join(" · "),
          }),
        ]),
        element("span", {
          className: `state ${item.state}`,
          textContent: stateLabel(item),
        }),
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
      return "skipped";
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

function summarise(batch) {
  const items = itemsInOrder(batch);
  return {
    done: items.filter((item) => item.state === ITEM_STATE.done).length,
    review: items.filter((item) => item.state === ITEM_STATE.needsReview).length,
    failed: items.filter((item) => item.state === ITEM_STATE.failed).length,
  };
}

function timeOf(iso) {
  if (!iso) return "no time";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? "no time"
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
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
  if (!state.connection) {
    connectionEl.textContent = "Not connected";
    return;
  }
  const provider = state.providers.find((p) => p.id === state.connection.providerId);
  connectionEl.replaceChildren(
    element("span", { textContent: `${provider?.name ?? state.connection.providerId} · ` }),
  );
  const disconnect = element("button", { className: "link", textContent: "disconnect" });
  onClick(disconnect, () => send("DISCONNECT"));
  connectionEl.append(disconnect);
}

/**
 * Re-render from storage, keeping the user's place.
 *
 * The view is rebuilt wholesale on every change, and during a run that is several writes
 * per dive. Without this, a scrolled list snaps back to the top each time and a focused
 * checkbox loses focus mid-click — the list becomes unusable exactly when there is most to
 * watch. Anything scrollable carries an id ending in `-list`, and rows carry stable ids, so
 * both can be restored by identity rather than by position.
 */
async function refresh() {
  const state = await send("GET_STATE");

  const scrollTops = new Map();
  for (const el of viewEl.querySelectorAll("[id$='-list']")) scrollTops.set(el.id, el.scrollTop);
  const focusedId = document.activeElement?.id || null;

  // Review targets are the one control whose value is not held in storage — it exists only
  // in the DOM until Attach is pressed — so it has to be carried across the rebuild by hand.
  const picked = new Map();
  for (const el of viewEl.querySelectorAll("select[id^='target-']")) picked.set(el.id, el.value);

  renderConnection(state);
  viewEl.replaceChildren(...VIEWS[viewFor(state)](state));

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

  if (state.run?.error) showError(state.run.error);
}

// A run writes storage several times per activity; coalesce those into one repaint so the
// list is not rebuilt from under the user's cursor mid-scroll.
let repaint = null;
onChange(() => {
  clearTimeout(repaint);
  repaint = setTimeout(() => refresh().catch(showError), 120);
});

refresh().catch(showError);
