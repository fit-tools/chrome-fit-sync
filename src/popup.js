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

/** The chosen search mode. Lives only while the popup is open. */
let searchMode = "lastSync";

/**
 * What to search: everything new, everything since a date, or one window.
 *
 * The everyday case is the first — sign in, press once, take whatever has appeared since
 * last time. The other two exist for backfilling, which is a different job: open-ended from
 * a date, or a window that can be stepped through history.
 *
 * None of them caps the result: whatever the window holds is what gets synced.
 */
function renderReady(state) {
  const suggested = state.suggestedWindow;
  // With nothing synced yet, "since the last sync" has no anchor and is not a useful
  // default; fall back to a window.
  if (!state.syncedThrough && searchMode === "lastSync") searchMode = "range";

  const from = element("input", { type: "date", id: "from", value: suggested.from });
  const to = element("input", { type: "date", id: "to", value: suggested.to });
  const since = element("input", {
    type: "date",
    id: "since",
    value: state.syncedThrough?.slice(0, 10) ?? state.historyStart,
  });

  const find = element("button", { className: "primary", textContent: "Find dives" });
  onClick(find, () => {
    if (searchMode === "range" && from.value && to.value && from.value >= to.value) {
      throw new Error("The end date has to be after the start date");
    }
    if (searchMode === "since" && !since.value) throw new Error("Pick a date to search from");
    return send("DISCOVER", {
      mode: searchMode,
      from: searchMode === "since" ? since.value : from.value || undefined,
      to: searchMode === "range" ? to.value || undefined : undefined,
    });
  });

  const nodes = [];

  const modes = [
    {
      id: "lastSync",
      label: "New dives only",
      disabled: !state.syncedThrough,
      hint: state.syncedThrough
        ? `Everything after ${state.syncedThrough.slice(0, 10)}.`
        : "Nothing synced yet. Use one of the options below first.",
      fields: [],
    },
    {
      id: "since",
      label: "Since a date",
      hint: "Every dive from that date onwards, newest first.",
      fields: [element("label", { htmlFor: "since", textContent: "From" }), since],
    },
    {
      id: "range",
      label: "A date range",
      hint: 'Completing a range moves "New dives only" forward to its end.',
      fields: [
        element("label", { htmlFor: "from", textContent: "From" }),
        from,
        element("label", { htmlFor: "to", textContent: "to" }),
        to,
      ],
    },
  ];

  for (const mode of modes) {
    const radio = element("input", {
      type: "radio",
      name: "mode",
      id: `mode-${mode.id}`,
      checked: searchMode === mode.id,
      disabled: Boolean(mode.disabled),
    });
    radio.addEventListener("change", () => {
      searchMode = mode.id;
      void refresh();
    });

    const block = element("div", { className: "mode" }, [
      element("div", { className: "row" }, [
        radio,
        element("label", { htmlFor: `mode-${mode.id}`, textContent: mode.label }),
      ]),
      element("p", { className: "hint", textContent: mode.hint }),
    ]);
    // Only the selected mode shows its inputs, so there is never a date field on screen
    // that the search will ignore.
    if (searchMode === mode.id && mode.fields.length > 0) {
      block.append(element("div", { className: "row indent" }, mode.fields));
    }
    nodes.push(block);
  }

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
    element("div", { className: "row" }, [
      element("label", { htmlFor: "language", textContent: "Workout names" }),
      language,
    ]),
    // Shows the format rather than describing it, so the choice is checkable before a run
    // rather than after a hundred workouts have been named.
    element("p", {
      className: "muted",
      textContent: `New workouts are named like "${autoWorkoutName({
        deepestDepthM: 42,
        diveCount: 12,
        discipline: "constant_weight",
        language: state.language,
      })}"`,
    }),
    element("div", { className: "actions" }, [find]),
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
      `Garmin's activity list ran out before reaching the start of this window (${coverage.scanned} activities read), so older dives in it are missing. Try a window closer to today.`,
    );
  }
  if (coverage.undated > 0) {
    notes.push(
      `${coverage.undated} dive${coverage.undated === 1 ? "" : "s"} had no start time in Garmin's list and could not be placed on a day, so ${coverage.undated === 1 ? "it was" : "they were"} left out. Open ${coverage.undated === 1 ? "it" : "them"} in Garmin Connect to check.`,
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
    element("p", { textContent: "Looking for dive activities…" }),
    element("p", {
      className: "muted",
      textContent:
        "Garmin's list has no date filter, so reaching an older window means reading back through everything more recent. This can take a minute.",
    }),
    element("div", { className: "actions" }, [cancel]),
  ];
}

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
          element("span", {
            className: "sub",
            textContent: `${item.localDate ?? "unknown date"} · ${item.typeKey ?? "dive"}`,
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

  const upload = element("button", {
    className: "primary",
    textContent: `Upload ${kept.length} dive${kept.length === 1 ? "" : "s"}`,
    disabled: kept.length === 0 || !state.batch.discipline,
  });
  onClick(upload, () => send("START_UPLOAD"));

  const discard = element("button", { className: "link", textContent: "Discard batch" });
  onClick(discard, () => send("RESET"));

  return [
    element("p", {
      textContent:
        `Found ${items.length} dive activit${items.length === 1 ? "y" : "ies"} ` +
        (state.batch.to
          ? `in ${state.batch.from?.slice(0, 10)} – ${state.batch.to.slice(0, 10)}`
          : `since ${state.batch.from?.slice(0, 10) ?? "the start"}`) +
        ". Untick anything you do not want.",
    }),
    ...coverageNotes(state),
    list,
    element("div", { className: "row" }, [
      element("label", { htmlFor: "discipline", textContent: "Discipline" }),
      picker,
    ]),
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
        ? `Stopping after this dive — ${done} of ${items.length} handled.`
        : `Uploading ${done} of ${items.length}…`,
    }),
    element("progress", { max: items.length, value: done }),
    element("p", {
      className: "muted",
      textContent: stopping
        ? "The dive in flight is allowed to finish so its upload is not left unlinked."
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
          "Stopped. The dives not yet handled are still selected — press Upload again to carry on where it left off.",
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

  nodes.push(element("h2", { textContent: "All dives" }), itemList(items));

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
