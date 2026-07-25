/**
 * Popup — the only UI, and a pure view.
 *
 * It holds no state of its own: every render comes from `chrome.storage.local` via the
 * service worker, and a storage change re-renders. That is what lets the user close the
 * popup (which they must, to approve the pairing code in another tab) and come back to a
 * run that kept going without them.
 */

import { DEPTH_DISCIPLINES, DISCIPLINE_LABELS } from "./lib/fit-import-logic.js";
import { ITEM_STATE, RUN_PHASE, itemsInOrder, onChange } from "./lib/storage.js";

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

function renderReady(state) {
  const since = element("input", { type: "date", id: "since" });
  const find = element("button", { className: "primary", textContent: "Find dives" });
  onClick(find, () => send("DISCOVER", { since: since.value || undefined }));

  const nodes = [
    element("p", {
      textContent: "Fit Sync reads the dive activities in your own Garmin Connect session.",
      className: "muted",
    }),
    element("div", { className: "row" }, [
      element("label", { htmlFor: "since", textContent: "Since" }),
      since,
      find,
    ]),
  ];

  if (state.batch) {
    const summary = summarise(state.batch);
    nodes.push(
      element("p", {
        className: "muted",
        textContent: `Last batch: ${summary.done} synced, ${summary.review} to review, ${summary.failed} failed.`,
      }),
    );
  }
  return nodes;
}

function renderDiscovery(state) {
  const items = itemsInOrder(state.batch);
  const kept = items.filter((item) => item.selected);

  const list = element("div", { className: "list" });
  for (const item of items) {
    const checkbox = element("input", { type: "checkbox", checked: item.selected });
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
      textContent: `Found ${items.length} dive activit${items.length === 1 ? "y" : "ies"}. Untick anything you do not want.`,
    }),
    list,
    element("div", { className: "row" }, [
      element("label", { htmlFor: "discipline", textContent: "Discipline" }),
      picker,
    ]),
    element("div", { className: "actions" }, [upload, discard]),
  ];
}

function renderProgress(state) {
  const items = itemsInOrder(state.batch).filter((item) => item.selected);
  const done = items.filter((item) => item.state !== ITEM_STATE.discovered).length;

  return [
    element("p", { textContent: `Uploading ${done} of ${items.length}…` }),
    element("progress", { max: items.length, value: done }),
    element("p", {
      className: "muted",
      textContent: "You can close this popup — the sync keeps running.",
    }),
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
  ];

  if (review.length > 0) {
    nodes.push(element("h2", { textContent: "Needs your decision" }));
    const list = element("div", { className: "list" });
    for (const item of review) list.append(reviewRow(item, state));
    nodes.push(list);
  }

  nodes.push(element("h2", { textContent: "All dives" }), itemList(items));

  const reset = element("button", { textContent: "Done" });
  onClick(reset, () => send("RESET"));
  nodes.push(element("div", { className: "actions" }, [reset]));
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

  const actions = element("div", { className: "actions" });

  if ((item.candidates ?? []).length > 0) {
    const picker = element("select");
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

  const create = element("button", { textContent: "New workout" });
  onClick(create, () =>
    send("RESOLVE_REVIEW", {
      activityId: item.activityId,
      action: "create",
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
  const list = element("div", { className: "list" });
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
  discovering: () => [element("p", { textContent: "Looking for dive activities…" })],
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

async function refresh() {
  const state = await send("GET_STATE");
  renderConnection(state);
  viewEl.replaceChildren(...VIEWS[viewFor(state)](state));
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
