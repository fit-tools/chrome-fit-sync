# Fit Sync — Chrome extension popup

A design brief for Claude Design. Describes **what the popup does and says**, and the visual
language it has to match: the freediver.club training planner.

---

## What this is

A Chrome extension popup. The user is a freediver whose Garmin watch recorded their dives.
The popup pulls those dives out of Garmin Connect and files them into freediver.club as
training workouts.

It is not a dashboard. It is a **short, linear task** done occasionally: press a button,
glance at a list, answer one question, press upload, watch a bar. Then close it.

---

## Hard constraints

- **Fixed width 400px.** Chrome popups top out at 800 and this one is 400.
- **Max height ~600px.** Chrome clips past that and the popup scrolls internally, which is
  unpleasant. Designs must fit, or be explicit about what scrolls.
- **The popup can be closed at any moment and the work continues** in a background worker.
  Every screen is a resumption point, not a step in a wizard the user must stay inside.
- **No external network for assets.** Fonts, icons and images ship inside the extension. No
  CDN, no Google Fonts link. Roboto and any lucide icons must be embedded.
- Light and dark both required — Chrome popups follow the OS theme.
- Built as plain HTML/CSS assembled in JavaScript. No framework, no bundler, no Tailwind
  build step. Output should be plain HTML + CSS, or trivially translatable to it: Tailwind
  class strings are useful as a *specification*, but the result has to be hand-written CSS.

---

## Visual language — the freediver.club planner

Source: `web/planner-plus100` (Next.js, Tailwind + shadcn/ui "new-york" + Radix, `--radius:
0.5rem`, dark mode class-based).

### Palette

The palette is **achromatic**. White/grey/black surfaces and text; the only brand hue is an
orange used almost nowhere. Colour is reserved for **data encoding** — discipline, status,
effort — never for decoration.

| Role | Light | Dark |
|---|---|---|
| background | `#FFFFFF` | `#121212` |
| card / popover | `#FFFFFF` | `#121212` *(same as background — cards read by their border)* |
| foreground | `#0A0A0A` | `#FAFAFA` |
| muted surface | `#F5F5F5` | `#262626` |
| muted foreground | `#737373` | `#A3A3A3` |
| border (hairline) | `#CED4DA` *(cool grey, not neutral)* | `#262626` |
| input border | `#CCCCCC` | `#262626` |
| primary button bg / fg | `#171717` / `#FAFAFA` | `#FAFAFA` / `#171717` **(inverted)** |
| destructive | `#EF4444` | `#7F1D1D` |
| brand | `#FF700A` | `#FF700A` |

Note the primary button inverts: near-black on white in light mode, near-white on black in
dark. The brand orange is used only for the "today" pill in the planner's calendar — treat it
as an accent to be spent once, if at all.

Status colour is expressed with raw palette hues, not tokens: success `#22C55E`/`#16A34A`,
warning `#F97316`/`#F59E0B`, danger `#EF4444`.

### Discipline colours (theme-independent)

These are identity. The popup asks the user to pick one, so they should look the way they do
in the app:

| Code | Discipline | Hex |
|---|---|---|
| **CWT** | constant weight | `#EF4444` |
| **CWTB** | constant weight bifins | `#EC4899` |
| **FIM** | free immersion | `#6366F1` |
| **CNF** | constant weight no fins | `#F59E0B` |
| **Hang** | hang | `#14B8A6` |
| **Other** | other | `#6B7280` |

Rendered in the planner as a solid pill: `px-2 py-0.5 rounded text-[11px] font-semibold
text-white` on the discipline hue.

### Typography

**Roboto**, weights 400 / 500 / 600 / 700, antialiased. (Montserrat 700 exists but only for
the marketing wordmark — not applicable here.)

| Use | Size | Weight / treatment |
|---|---|---|
| uppercase eyebrow above a control group | 10px | 600, `letter-spacing: 0.1em` |
| discipline pill | 11px | 600 |
| meta, dates, hints, badges | 12px | 400 |
| body, buttons, inputs, list titles | 14px | 400, titles 500 |
| large value / card title | 24px | 600, `letter-spacing: -0.02em` |

Section headings in the planner's diary are `14px 600 uppercase tracking-wide` in muted
foreground over a hairline — a good model for the popup's group labels.

### Shape, depth, rhythm

- Radii: **8px** on containers, **6px** on controls, 4px on checkboxes, 12px on stat tiles.
- **Borders are always 1px** and always the border token. This is the primary separator in
  the whole design — lists use `divide-y` hairlines, not gaps.
- **Shadows are almost absent.** `0 1px 2px rgba(0,0,0,.05)` on cards, a touch more on
  popovers. Nothing floats.
- Padding: **16px** card interiors, 14px for tiles, 12px for dense cells.
- Gaps: 4px inside a text block, 8px icon-to-label, 12px between card sections, 16px grids.
- Transitions are `transition-colors` at 150ms. Enter animations are a 200–300ms fade with a
  10px rise or a 0.95 scale.

### Control specs

```
Button (primary)   h-36px  px-16  radius-6  14px/500  bg #171717  fg #FAFAFA
                   hover: 90% opacity   focus: 1px ring   disabled: 50% opacity
Button (outline)   h-36px  px-16  radius-6  14px/500  1px border, transparent bg
                   hover: muted surface
Button (ghost)     no border, no bg; hover: muted surface
Select trigger     h-36px  px-12  radius-6  14px  1px border  chevron 16px at 50% opacity
                   placeholder text in muted foreground
Input / date       h-36px  px-12  radius-6  14px  1px border  transparent bg
Checkbox           16×16  radius-4  1px border in foreground
                   checked: solid foreground fill, white 16px check
Badge              px-10 py-2  radius-6  12px/600
```

---

## The screens

### 1. Not connected
- *"Choose where your Garmin dives should go."*
- A list of destination services. Today there is one, **freediver.club**, with a **Connect**
  button. Others sit greyed with **Coming soon** — the list has to survive disabled rows.

### 2. Pairing
- A six-character **link code**, large and monospaced — the hero of the screen. The user
  reads it off and confirms it on a web page.
- *"Approve this device in your account:"*
- *"Open the approval page and confirm. Expires in about 12 min."* (counts down)
- **Open approval page** (primary), **Start over**, **Cancel**.
- Expired variant: *"This code has expired."* with **New code** and **Cancel**.

### 3. Ready — how far back to look

Every option is one press. Nothing on this screen is ever disabled.

```
[ New dives ]                            ← primary; only once something has synced
Everything after 2026-07-31.

SEARCH THE LAST
[ 1 week ] [ 1 month ] [ 1 year ] [ 10 years ]

OR AN EXACT RANGE
From [ 2024-08-01 ]  to  [ 2026-08-01 ]
[ Find dives ]

▸ Workout names
```

- **New dives** searches from the stored watermark. On a fresh install it is absent entirely
  — it used to be present and *disabled*, and that is precisely what left the first tester
  saying *"not sure what I should see or do next."* Never bring back a disabled default.
- The four spans search immediately on press, open-ended up to now.
- The range defaults to the last two years. Its end date is exclusive.
- **▸ Workout names** is a collapsed disclosure holding a language select (English / Polski /
  Deutsch / 한국어) and a live sample: *New workouts are named like "42m CWT · 12 dives"*.
- A quiet footer may appear: *"Last window: 12 synced, 1 to review, 0 failed."*

The four spans plus a primary button is a lot of button on 400px. Getting the visual weight
right — one clearly primary action, four clearly secondary ones, a tertiary range — is the
main design problem on this screen.

### 4. Searching
- *"Looking for freediving sessions…"*
- *"Garmin's list has no date filter, so reaching an older window means reading back through
  everything more recent. This can take a minute."*
- **Cancel**, which is not decorative — this genuinely can sit for a minute.
- Needs an indeterminate progress indication.

### 5. Review — the batch **(the screen that matters most)**

```
Found 5 freediving sessions since 2024-01-01.
Only Garmin "Apnea Diving" activities are imported — pool and scuba
sessions are left alone.

┌──────────────────────────────────────────────────────────┐
│  How did you dive?   [ Pick a discipline…          ▾ ]   │
│                                                          │
│  Your Garmin does not record which freediving discipline │
│  you did, so every session below is tagged with this     │
│  one. You can change it per workout in freediver.club    │
│  afterwards.                                             │
└──────────────────────────────────────────────────────────┘

Untick anything you do not want.
┌──────────────────────────────────────────────────────────┐
│  ☑  Bohol Apnea                                          │
│     2026-02-26                                           │
│  ☑  Panglao Line                                         │
│     2026-02-19                            (scrolls)      │
└──────────────────────────────────────────────────────────┘

Pick a discipline above to enable upload.
[ Upload 5 sessions ]   Discard batch
```

Requirements, not preferences:

- **The discipline question comes before the list.** It used to sit underneath, beside the
  button, and users read it as a *filter* over the list above it. It has to look like a
  decision being made, not a control acting on the list.
- The explanation answers the two things a user cannot otherwise know: *why is it asking* and
  *is this permanent*. Both must stay legible — do not shrink them away.
- Upload is disabled until a discipline is chosen and at least one row ticked. **A disabled
  button always carries its reason, visible without scrolling.**
- Rows are a name and a date. Nothing more — an earlier version showed the raw Garmin type
  string, and that is what made the picker look like a filter.
- The list scrolls internally (~260px cap); a batch can be 150 rows.
- Discipline options are the six in the table above.
- Warning banners appear between header and picker, e.g. *"Garmin's activity list ran out
  before reaching the start of this window (3000 activities read), so older sessions in it
  are missing."* Noticeable, but not an error.

### 6. Uploading
- Progress bar, **3 of 5 sessions handled**.
- **Stop** (becomes *Stopping…*, disabled, once pressed).
- Stopping: *"Stopping after this session — 3 of 5 handled."* / *"The session in flight is
  allowed to finish so its upload is not left unlinked."*
- Rows stay visible with live state labels: **queued · downloading · uploading · uploaded ·
  linking · synced · already there · needs review · failed**. Three semantic states plus
  neutral: synced positive, needs-review warning, failed danger.

### 7. Finished
- **All sessions** — the full list with final states.
- *"Complete through 2026-02-26. New dives now start from there."*
- Anything needing attention gets a **review queue** above the list: a card per session with
  its name and time, a select of candidate workouts to attach to, and **Attach**, **Create
  new**, **Skip**. Occasionally a warning inside one: *"A workout was created for this dive
  but not linked to it."*
- **Upload remaining 2**, **Retry failed**, **Done**.

Plus an error bar that can appear at the bottom of any screen.

---

## Voice

Plain, specific, honest about limits. Present tense, no exclamation marks, no encouragement.
It says what happened and what it could not do — *"Garmin's activity list ran out before
reaching the start of this window, so older sessions in it are missing"* — rather than hiding
a partial result behind a success message. Keep that.

Vocabulary that must stay precise:

- A **session** is one Garmin activity, which becomes one workout. It contains many **dives**.
  Never interchangeable — a button reading "Upload 153 dives" for 153 sessions overstated the
  count by an order of magnitude and confused the first tester.
- **Discipline** means the freediving discipline (CWT, FIM…), never the activity type.

---

## What to design for

It should feel like a small native extension of the planner — same palette, type, radii and
control shapes — not a separate tool that happens to talk to it. The user opens it for thirty
seconds; favour clarity and calm over personality. The two screens worth real attention are
**Ready**, because it is where a new user decides whether this thing works at all, and
**Review**, because it holds the only irreversible decision in the flow.
