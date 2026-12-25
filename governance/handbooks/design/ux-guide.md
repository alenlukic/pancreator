# UX design handbook

The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** in this
document indicate requirement levels as defined by RFC 2119 and RFC 8174.

This handbook is the durable UI/UX standard for Pancreator design stages. `DESIGN-001`
references the applicable sections on each design invocation card. Keep guidance
high-signal; raw research notes belong in run evidence, not here.

[`tooling-and-iteration.md`](tooling-and-iteration.md) owns the capture-score-fix loop and
the installed design tools.

## Core UX laws and principles

Use each law as: statement → design implication → when it bites. The laws explain why a
pattern works. The pattern sections below say what to build. Sources are listed under
[References](#references).

### Decision and complexity

- **Hick’s Law / Choice Overload** — Decision time grows with number and complexity
  of choices. Prefer progressive disclosure, defaults, and recommended paths. When users
  must compare, put the options side by side. Bites when settings, nav, or wizards dump
  every option at once, and when hidden options make the visible ones look like the full set.
- **Tesler’s Law** — Some complexity cannot be removed; decide whether the system or
  the user absorbs it. Bites when “simple UI” silently shifts hard work onto operators.
- **Occam’s Razor** — Prefer the simplest design that meets the job. Remove elements until
  removing one more would break the task. Bites when novelty or decoration is mistaken for
  value, and when labels are simplified until they no longer say what they mean.
- **Cognitive Load** — Minimize extraneous mental work; keep load task-relevant. Bites
  when labels, layout, and copy force relearning or parallel recall.
- **Cognitive Bias** — Users and designers both rely on mental shortcuts. Defaults, order,
  and framing steer decisions. Bites when a default serves the product more than the user,
  and when a designer reads test results as confirmation.
- **Parkinson’s Law** — Work expands to fill available time. In the product, finish a task
  faster than users expect with autofill and remembered values. In the process, timebox
  variants. Bites in long forms and in open-ended redesign without a stopping rule.
- **Pareto Principle** — Prioritize the critical ~20% of flows that deliver most value.
  Bites when edge cases dominate the first prototype.

### Interaction and targets

- **Fitts’s Law** — Time to acquire a target depends on distance and size. Enlarge and
  place primary actions for easy reach, and space neighbors apart. Bites with tiny
  icon-only controls far from the pointer or thumb.
- **Doherty Threshold** — Keep interactive feedback under ~400ms or show progress.
  Bites when actions appear dead and users re-click.
- **Postel’s Law** — Accept input liberally; emit strict, predictable output. Bites when
  forms reject recoverable typos without helping.

### Memory, attention, and familiarity

- **Jakob’s Law / Mental Model** — Users expect patterns from other products. Match
  conventions unless novelty is the product. When a familiar surface changes, let users
  keep the old version for a limited time. Bites when custom chrome fights learned
  behavior.
- **Miller’s Law / Chunking / Working Memory** — Working memory is small and fades within
  seconds. Group into meaningful chunks and let the UI carry state. Do not cite “seven
  items” as a cap on navigation or lists that stay visible. Bites with long unlabeled lists
  and cross-screen recall requirements.
- **Serial Position Effect** — First and last items are remembered best. Put critical
  actions at list/nav ends. Bites when primary CTAs hide in the middle.
- **Selective Attention** — Users notice goal-related stimuli and miss the rest. Content
  that looks like an ad is skipped, and simultaneous changes hide each other. Bites when
  banners and badges steal focus from the task.
- **Paradox of the Active User** — People skip manuals and start using the product.
  Put guidance in-flow and recoverable. Bites when first-run depends on unread docs.
- **Zeigarnik Effect** — Incomplete tasks stick in memory. Use resume cues carefully.
  Bites when open loops create anxiety without a clear next step.

### Perception and hierarchy

- **Laws of Proximity, Common Region, Similarity, Uniform Connectedness, Prägnanz** —
  Group related UI; separate unrelated; keep hierarchy simple and consistent. Bites when
  spacing and borders contradict the information architecture.
- **Von Restorff Effect** — The different item stands out. Reserve for one primary CTA
  or alert. Bites when everything is emphasized.
- **Aesthetic-Usability Effect** — Attractive UI is judged more usable. Polish helps
  trust but MUST NOT substitute for verified usability. Bites when beauty hides broken
  flows.
- **Peak-End Rule / Goal-Gradient / Flow** — Shape memorable peaks and endings; show
  progress toward goals; protect immersion with clear feedback. Bites when errors end
  the session without recovery or when progress is invisible.

### Quality lenses (IxDF)

Design packages SHOULD address usefulness, usability, findability, credibility,
desirability, accessibility, and value for the primary user and job.

### Norman action cycle (RIT)

Design for gulfs of execution and evaluation: users MUST be able to see what to do,
how to do it, and whether it worked. Provide planning cues, visible affordances,
efficient physical targets, and clear outcome feedback.

Match the prevention to the error. A **slip** is a correct plan carried out wrongly:
separate risky actions from frequent ones and offer undo. A **lapse** is a forgotten step:
keep sequences short and carry state. A **mistake** is a wrong plan: explain consequences
before the user commits.

## Choosing a pattern

Start from the user’s need, then pick the simplest pattern that meets it. The target’s own
design system wins when it already has a component for the job. Native HTML elements come
before custom widgets.

| The user needs to                               | Use                                | Avoid                                                       |
| ----------------------------------------------- | ---------------------------------- | ----------------------------------------------------------- |
| Pick one of a few options                       | Radio group, all options visible   | A select that hides options users need to compare           |
| Pick one of many known options                  | Select, or combobox with filtering | A radio list that pushes the form off screen                |
| Pick several options                            | Checkbox group                     | A multi-select that hides what is chosen                    |
| Turn a setting on or off, effective at once     | Switch                             | A switch that needs a separate Save                         |
| Accept or include something, saved later        | Checkbox                           | A switch inside a submitted form                            |
| See more detail in place                        | Disclosure (`details`, accordion)  | Hiding content most users need                              |
| Move between peer views of one object           | Tabs                               | Tabs for ordered steps, or for content users must compare   |
| Inspect an item without losing the list         | Side panel or split view           | A modal that covers the list                                |
| Work on one item in depth, or share a link      | Its own page with a URL            | A modal holding a long form                                 |
| Make a decision before anything continues       | Modal dialog                       | A modal for news, tips, or routine confirmations            |
| Reach secondary actions on an item              | Menu button labeled for that item  | A row of unlabeled icons; actions that appear only on hover |
| Get a short hint about a control                | Visible help text, then a tooltip  | A tooltip holding required, long, or interactive content    |
| Compare records across the same attributes      | Table                              | A card grid that scatters the compared values               |
| Browse items that differ in shape or are visual | Cards or a list                    | A table with mostly empty columns                           |
| Read the attributes of one record               | Description list                   | A two-column table with no header meaning                   |
| Complete steps that depend on earlier answers   | Multi-step flow with a review step | A wizard for a form that fits on one page                   |

A control MUST look like what it does: links navigate, buttons act.

## Layout and page anatomy

### Order on the page

A working screen SHOULD answer these questions from top to bottom:

1. **Where am I?** Location cue and one `h1` that names the object or task.
2. **What is its state?** Status, freshness, and anything blocking the user.
3. **What can I do?** One primary action near the title or at the end of the task.
4. **What is the detail?** Content grouped by the user’s questions, most used first.
5. **What else exists?** History, metadata, and rare or destructive actions last.

### Grouping

- Space inside a group MUST be smaller than space between groups. A useful default is a
  ratio of 1:2 or more, for example 8px inside and 24px between.
- Group with space first, then a heading, then a background, then a border. Add the next
  device only when the previous one is not enough.
- Do not nest cards inside cards. Use headings and dividers inside a card.
- Align related values to one edge. Each extra alignment edge reads as another group.

### Responsive behavior

- Design the narrowest layout first, then add columns when the content earns them.
- Content MUST reflow at 320 CSS px wide without two-way scrolling. Data tables, maps, and
  diagrams MAY scroll inside their own labeled region.
- Set breakpoints where the content breaks, rather than at device names.
- Keep body text to about 45–75 characters per line with a line height near 1.5.
- Keep reading order, DOM order, and tab order the same at every width.
- Sticky headers and footers MUST NOT fully cover the focused element.

| Region         | Narrow                             | Wide                              |
| -------------- | ---------------------------------- | --------------------------------- |
| Navigation     | Menu button with a visible label   | Persistent side or top navigation |
| List + detail  | List, then a detail page and back  | Split view                        |
| Filters        | Button that shows the active count | Visible beside or above results   |
| Primary action | Full width, within thumb reach     | Beside the title or end of form   |
| Wide table     | Scrolling region, or stacked rows  | Full table                        |

## Navigation and wayfinding

- Mark the current location with `aria-current` and a cue that is not color alone.
- Use the user’s nouns for destinations. One thing has one name in navigation, headings,
  buttons, and messages.
- Search, filters, sort, tab, and page SHOULD live in the URL, so reload, back, and sharing
  keep the view.
- Back MUST return users to their previous scroll position, filters, and selection.
- Keep the query and active filters visible beside the results, each removable, with one
  control that clears them all.
- Use breadcrumbs for hierarchy deeper than two levels. Do not use them as history.
- Differentiate visited, selected, and focused items. They are three separate states.

## Forms and input

### Structure

- Ask only for what the task needs now. Fill in what the system already knows, and do not
  ask for the same information twice in one process.
- Use one column. Put short related fields, such as city and postcode, on one row only when
  they read as one answer.
- Every field MUST have a visible label. Placeholder text MUST NOT act as the label.
- Put format help before the input, where users see it before they type.
- Mark the minority: label optional fields when most are required, or the reverse.
- Size inputs to the expected answer, and set `type`, `inputmode`, and `autocomplete`.
- Name the submit button after its result, such as “Create project”.

### Accepting input

- Trim spaces and ignore harmless punctuation in codes, phone numbers, and card numbers.
  Then show the normalized value.
- Accept names with one letter, spaces, hyphens, apostrophes, and diacritics.
- Allow paste and password managers in every field, including passwords and one-time codes.

### Validation and errors

- Validate on submit by default. Validate earlier only where waiting costs the user real
  effort, such as a character limit or a taken username. Do not flag a field while the user
  is still typing a first answer.
- Keep submit enabled and explain what is missing. A disabled button gives no reason.
- Keep every value the user entered after a failed submit.
- Put each error next to its field, in text, linked with `aria-describedby`, and set
  `aria-invalid`.
- When a form can fail in several places, add an error summary at the top. Link each entry
  to its field, use the same wording, and move focus to the summary.
- Say what is wrong and how to fix it, without blame.

| Instead of           | Write                                                        |
| -------------------- | ------------------------------------------------------------ |
| Invalid date         | Enter a start date after 1 March 2026                        |
| Field required       | Enter a project name                                         |
| Error 409            | A project named “atlas” already exists. Choose another name  |
| Something went wrong | Changes were not saved because the connection dropped. Retry |

```html
<div class="field">
  <label for="slug">Project slug</label>
  <p id="slug-help">Lowercase letters, numbers, and hyphens.</p>
  <input
    id="slug"
    name="slug"
    value="Atlas 2"
    aria-invalid="true"
    aria-describedby="slug-error slug-help"
  />
  <p id="slug-error" class="error">Error: Remove the space. Try “atlas-2”.</p>
</div>
```

### Multi-step flows

- Show the step name, the position, and the total when the total is known.
- Save each step. Leaving and returning MUST NOT lose completed work.
- Let users go back without losing later answers that are still valid.
- End with a review step when the result is costly or hard to reverse.

## Actions and confirmation

### Match friction to consequence

| Consequence                        | Pattern                                                          |
| ---------------------------------- | ---------------------------------------------------------------- |
| Reversible, low cost               | Act at once and show the result                                  |
| Reversible, easy to do by accident | Act at once and offer Undo                                       |
| Hard to reverse                    | Confirm, naming the object and the consequence                   |
| Irreversible with wide impact      | Confirm, plus a deliberate step such as typing the object’s name |

Prefer undo to confirmation. Repeated confirmations train users to accept without reading.

### Confirmation dialogs

- The title asks about the specific action. The body states what will change, what will not,
  and whether it can be undone.
- Buttons name the outcomes. “OK”, “Yes”, and “Are you sure?” MUST NOT carry the meaning.
- Focus SHOULD start on the least destructive action, and Escape MUST cancel.
- The destructive button uses the danger token and a verb. Color alone is not the warning.

```html
<dialog aria-labelledby="del-title" aria-describedby="del-body">
  <h2 id="del-title">Delete project “Atlas”?</h2>
  <p id="del-body">
    This deletes 14 runs and their reports. The repository is not changed. You
    cannot undo this.
  </p>
  <button type="button" autofocus>Keep project</button>
  <button type="button" class="danger">Delete project</button>
</dialog>
```

Open it with `showModal()`, which makes the page behind it inert.

### Button hierarchy

- Use at most one primary button per view. Other actions are secondary or plain text.
- Keep destructive actions away from frequent ones, both in position and in style.
- Keep a button’s label and width stable while it is working. Show the pending state inside
  it, and block a second submit.
- When an action is unavailable, say why next to it. Hide it only when the user can never
  use it.
- Bulk actions state the count, such as “Archive 12 runs”, and report partial failures by
  item.

## Feedback, loading, and long-running work

### Response by duration

Every action MUST show an acknowledgement, such as a pressed or pending state, within
~400ms. Add a loading indicator only when the wait passes about one second, because a
flash of loading UI is harder to follow than none.

| Expected wait | Show                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| Under 0.1s    | The result only                                                                               |
| 0.1–1s        | The pending state on the control                                                              |
| 1–10s         | A skeleton for a whole page, or a spinner with a label for one module                         |
| Over 10s      | Determinate progress and an estimate. If the total is unknown, the current step and work done |
| Minutes       | A background job with its own status page, and a way to leave and return                      |

- A skeleton MUST match the final layout. An empty frame reads as a broken page.
- Reserve space for late content so the page does not jump.
- For shipped web UI, aim for LCP within 2.5s, INP within 200ms, and CLS within 0.1 at the
  75th percentile.
- Optimistic updates suit actions that rarely fail. On failure, restore the old value and
  say so where the user acted.
- Progress MUST be real. The Laws of UX sources note that artificial progress and added
  delay can raise motivation or trust. This handbook does not allow either.

### Choosing the message surface

| Message                                | Surface                                          |
| -------------------------------------- | ------------------------------------------------ |
| Concerns one field or row              | Inline, next to it                               |
| Concerns the whole page or task        | Banner at the top of that region, until resolved |
| Confirms a minor action                | Toast, or a status line near the action          |
| Needs a decision before work can go on | Modal dialog                                     |
| Arrives while the user is elsewhere    | Notification with a link to the object           |

- Errors and messages with a needed action MUST NOT appear only in a toast that times out.
- Announce non-urgent updates with `role="status"` and urgent ones with `role="alert"`.
  Neither moves focus. The live region SHOULD exist in the page before its text changes.

### Supervised and automated work

Use these patterns for agents, pipelines, and jobs that act on the user’s behalf.

- Show the current step, the last real activity with its time, and what happens next.
- Separate **working**, **waiting on you**, **stalled**, **failed**, and **done**. Never
  show stalled work as working.
- Put “waiting on you” first, with the decision, its consequence, and the evidence together.
- An approval shows exactly what will run or change. Approve and reject carry equal clarity.
- Offer stop, and state what stopping leaves behind.
- Label generated content and link claims to their sources. Show uncertainty in words.
- Put a summary first and the raw log one step away.

## State patterns

Every data-bearing view MUST define the states below that it can reach. A design that shows
only the ideal state is incomplete.

| State           | Must show                                                                  |
| --------------- | -------------------------------------------------------------------------- |
| First use       | What will appear here, why it is useful, and the action that creates it    |
| No results      | The query and filters in force, and a way to clear or widen them           |
| Cleared         | Confirmation that nothing is left to do                                    |
| Loading         | Layout placeholder, following the duration table                           |
| Partial         | What loaded, what did not, and a retry for the missing part only           |
| Stale           | The data, its age, and a refresh control                                   |
| Error           | What failed, whether work was saved, and the next step                     |
| No permission   | What is restricted, and who can grant access                               |
| Offline         | What still works, and what will sync later                                 |
| Success         | The outcome, a link to the result, and the likely next task                |
| Extreme content | Very long names, zero, one, thousands, and missing values without breakage |

- First use, no results, and an error MUST NOT share one generic empty message.
- Keep old data on screen during a refresh. Do not replace it with a spinner.

## Tables, lists, and dashboards

### Tables

- Put the identifying column first and make it the link to the record.
- Align text left and numbers right with `font-variant-numeric: tabular-nums`. Put units in
  the header.
- Sortable headers are buttons, and the active column carries `aria-sort`.
- Show the default sort and the total count. State when results are truncated.
- Keep one or two frequent row actions visible. Put the rest in a menu button.
- Distinguish zero, unknown, and not applicable. A blank cell explains none of them.
- Truncate only where the full value is reachable by keyboard and touch.
- Prefer pagination when users return to a position or compare. Infinite scroll suits
  browsing with no end point, and it needs a reachable footer.

### Status indicators

Status MUST combine text with color, and MAY add an icon. Keep the set small, use one word
per state across the product, and sort by what needs attention.

### Dashboards

- Start from the question the user acts on. Remove a metric that changes no decision.
- Give each number a label, a unit, a time range, and a comparison.
- Order by urgency: needs action, then at risk, then normal.
- Choose the chart for the task: line for change over time, bar for comparison, table for
  exact values. Bars start at zero.
- Label series directly where space allows. Provide the values as text or a table.
- Auto-refresh MUST NOT move content the user is reading, and needs a pause control.

## Onboarding and help

- Let users start the real task at once. Do not gate it behind a tour.
- Teach at the point of need: a useful empty state, a sample value, one line of help.
- Introduce advanced features after the basic task succeeds.
- Make every hint dismissible, and keep it findable afterwards.
- Offer keyboard shortcuts as an accelerator beside a visible control.

## Interface copy

- Lead with the outcome or the object. Cut any word that does not change the meaning.
- Use the same verb through a flow: “Archive” leads to “Archive run?” and “Run archived”.
- Use sentence case, and labels that make sense out of context. “Read the install guide”
  works in a link list, and “Click here” does not.
- Say “select” or “press” with the control’s visible name. Do not depend on position or
  color, such as “the green button on the right”.
- Avoid jokes in errors, blame, internal codes without a meaning, and words such as
  “illegal” or “abort”.
- Show absolute times where precision matters, with the time zone. Relative times MAY
  accompany them.
- Leave room for text to grow by about a third in translation.

## Visual emphasis, color, and motion

- Create emphasis with one or two of size, weight, color, and space. Using all of them
  leaves nothing for the next level.
- Use three text levels at most in one component: primary, secondary, and label.
- Reserve the accent color for interaction, and status colors for status.
- Design in grayscale first. If hierarchy fails without color, fix the layout.
- Check light and dark themes separately. A dark theme needs its own values.
- Use motion to explain a change of state or place. As a default, keep it to 100–300ms and
  animate only `transform` and `opacity`.
- Anything that moves by itself for more than five seconds MUST have a pause or stop
  control. Nothing may flash more than three times in one second.

## Honest design

The laws above can also be used against the user. A design MUST NOT:

- hide costs, consequences, or renewal terms until the last step;
- make refusing, canceling, or leaving harder than accepting;
- shame the user for refusing, such as “No, I like losing work”;
- preselect an option that costs money or shares data;
- show false scarcity, false urgency, or false progress;
- style an ad or a promotion as content or system status.

## Heuristic critique checklist

Score each item during design review. Severity-rank findings and cite the violated law
or principle. Prefer the minimal fix.

1. **Job clarity** — Primary user and success outcome are obvious within one glance of
   the entry screen (mental model / selective attention).
2. **Familiar patterns** — Navigation, controls, and terminology match platform
   conventions unless novelty is deliberate (Jakob).
3. **Decision complexity** — Choices are progressive, defaulted, or recommended; no
   unnecessary overload (Hick / choice overload).
4. **Information hierarchy** — Gestalt grouping and typography match IA; related items
   are proximate or enclosed (proximity / common region / similarity).
5. **Targets and reach** — Primary actions meet target-size and placement expectations
   (Fitts).
6. **Feedback latency** — Interactions acknowledge within ~400ms or show progress
   (Doherty).
7. **System status** — Users can tell current state, progress, and outcome (Norman
   evaluation gulf / peak-end recovery).
8. **Error prevention and recovery** — Hard-to-reverse actions confirm; errors explain
   and recover (Postel / peak-end).
9. **Cognitive load** — No forced recall across steps; UI carries needed state (Miller /
   working memory / cognitive load).
10. **States covered** — Empty, loading, partial, error, and success states are designed
    (flow / Zeigarnik resume).
11. **Accessibility baseline** — Semantics, contrast, focus, and target sizes meet the
    baseline below.
12. **Token consistency** — Color, type, and spacing come from declared tokens; one-off
    values are justified.
13. **Complexity ownership** — Irreducible complexity is assigned to system or user on
    purpose (Tesler).
14. **Emphasis discipline** — At most one primary emphasis per view (Von Restorff).
15. **Pattern fit** — Each control matches the need it serves, and deviations from the
    pattern sections are justified (Jakob / Occam).
16. **Honest design** — No deceptive default, wording, or obstruction (cognitive bias).

### Severity

| Level       | Meaning                                                             | Example                                     |
| ----------- | ------------------------------------------------------------------- | ------------------------------------------- |
| **Blocker** | A primary task fails, data is lost, or an accessibility MUST fails  | Focus is trapped in a panel                 |
| **High**    | The task succeeds only with an error, a workaround, or outside help | A failed save appears only in a brief toast |
| **Medium**  | The task succeeds with avoidable friction                           | Two labels name the same object             |
| **Low**     | Appearance only                                                     | One gap misses the spacing scale            |

A blocker is a hard finding: it fails the review until it is resolved.

Write a finding as: location, observed behavior, user consequence, checklist item, minimal
fix. For example: “Runs table, status column: failed and stalled differ only by hue. A
color-blind operator cannot tell them apart. Item 11. Add the status word.”

## Accessibility baseline

The floor is WCAG 2.2 level AA unless the brief documents a higher bar.

- **Semantics** — Prototypes MUST use landmark regions (`header`, `main`, `nav`,
  `section`, `footer`) and meaningful headings so section capture and assistive tech
  work.
- **Contrast** — Text MUST reach 4.5:1, or 3:1 when it is at least 24px, or 18.66px bold.
  Control boundaries, states, focus indicators, and meaningful graphics MUST reach 3:1
  against adjacent colors.
- **Color** — Color MUST NOT be the only sign of meaning, state, or a required action.
- **Focus** — Interactive elements MUST be keyboard reachable with a visible focus
  state; tab order MUST follow reading order. Focus MUST NOT be trapped outside a modal.
- **Target size** — Targets MUST be at least 24×24 CSS px or have equivalent spacing.
  Primary controls SHOULD be at least 44×44 CSS px on touch-class layouts; never rely on
  hover-only affordances for required actions.
- **Dragging** — Every drag action MUST have a single-pointer alternative, such as
  “Move up”, unless dragging is essential.
- **Name and role** — Buttons, links, and inputs MUST have accessible names; decorative
  imagery MUST be marked decorative. The accessible name MUST contain the visible label.
- **Hover and focus content** — It MUST be dismissible without moving the pointer, stay
  open while the pointer is over it, and persist until dismissed.
- **Zoom** — Text MUST scale to 200% without loss of content or function.
- **Time limits** — Users MUST be able to turn off, adjust, or extend them, except where
  the limit is essential.
- **Motion** — Non-essential motion MUST respect `prefers-reduced-motion`.

### Keyboard contract

Use the native element when one exists, because it supplies most of this behavior.

| Widget       | Keys                                                                           | Exposed state                            |
| ------------ | ------------------------------------------------------------------------------ | ---------------------------------------- |
| Modal dialog | Focus enters on open; Tab stays inside; Escape closes; focus returns to opener | `dialog`, `aria-labelledby`, inert page  |
| Tabs         | Tab reaches the active tab; arrows move between tabs                           | `aria-selected`, `aria-controls`         |
| Menu button  | Enter or Space opens and focuses the first item; Escape closes                 | `aria-haspopup`, `aria-expanded`         |
| Disclosure   | Enter or Space toggles                                                         | `aria-expanded` on the button            |
| Combobox     | Down enters the list; Enter accepts; Escape closes the list                    | `aria-expanded`, `aria-activedescendant` |
| Radio group  | Tab enters at the checked option; arrows move and select                       | `checked`, group label                   |
| Switch       | Space toggles                                                                  | `role="switch"`, `aria-checked`          |
| Tooltip      | Appears on focus and hover; Escape closes; never takes focus                   | `role="tooltip"`, `aria-describedby`     |

If the opener no longer exists when a dialog closes, move focus to the next logical place,
such as the list that held the deleted item.

## Design tokens

- Define tokens as CSS custom properties **before** laying out screens.
- Prefer semantic names (`--color-danger`, `--space-section`) over raw palette names in
  component rules.
- Establish spacing and type scales early; reuse them instead of magic numbers.
- Document token intent in the design spec so implementation can map to the target stack
  without redesigning hierarchy.
- Use the target’s tokens when they exist. The set below is a starting point for a surface
  with no design system, and `library/skills/polish.md` still requires operator approval
  before it becomes one.

```css
:root {
  color-scheme: light dark;

  --color-bg: #ffffff;
  --color-surface: #f6f7f9;
  --color-text: #1b1f24;
  --color-text-muted: #57606a;
  --color-border-control: #7a828c; /* 3:1 or more on bg and surface */
  --color-accent: #0b5cad;
  --color-on-accent: #ffffff;
  --color-danger: #b42318;
  --color-success: #1a6b3c;
  --color-warning: #8a5300;

  --space-1: 0.25rem;
  --space-2: 0.5rem; /* inside a group */
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-6: 1.5rem; /* between groups */
  --space-8: 2rem;
  --space-12: 3rem; /* between page sections */

  --text-sm: 0.875rem;
  --text-base: 1rem;
  --text-lg: 1.25rem;
  --text-xl: 1.5rem;
  --text-2xl: 2rem;

  --radius: 0.5rem;
  --target-min: 2.75rem; /* 44px */
  --duration: 160ms;
}

@media (prefers-color-scheme: dark) {
  :root {
    --color-bg: #12161b;
    --color-surface: #1b2128;
    --color-text: #e8ebef;
    --color-text-muted: #a5afbb;
    --color-border-control: #77828f;
    --color-accent: #7ab8f5;
    --color-on-accent: #0b1a2a;
    --color-danger: #ff9b91;
    --color-success: #7fd1a0;
    --color-warning: #f0b95a;
  }
}

:focus-visible {
  outline: 3px solid var(--color-accent);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  :root {
    --duration: 0ms;
  }
}
```

Every text color above reaches 4.5:1 on both backgrounds in both themes. Recheck contrast
after changing any value.

## Mock media and fidelity

- **Authoritative medium** — Self-contained HTML/interactive prototypes under the run’s
  `artifacts/mocks/` directory. No external build step or CDN dependency.
- Fidelity SHOULD match the question under test: structure and flow first; visual polish
  after hierarchy and states stabilize.
- For key screens, explore multiple variants before converging. Variants differ in
  structure, such as table or split view, rather than in color or radius.
- Use realistic content, including the longest and the emptiest cases. Placeholder Latin
  hides layout and copy defects.
- Make every state reachable in the prototype, for example through a labeled state switcher
  outside the mocked surface.

## References

The laws, the accessibility baseline, the response limits, and the web vitals targets come
from the sources below. Other values and pattern rules, such as spacing ratios, line
length, and motion duration, are Pancreator defaults. A design MAY deviate from a default
when it records the reason.

- Laws of UX site and linked resources: https://lawsofux.com/
- Laws of UX articles: https://lawsofux.com/articles/
- Jon Yablonski, _Laws of UX_ (2nd ed.) PDF research input for this handbook
- RIT UX design principles slides (ElGlaly), _UX Design Principles and Guidelines_ PDF
- Interaction Design Foundation, _The Basics of User Experience Design_ PDF
- W3C, WCAG 2.2: https://www.w3.org/TR/WCAG22/
- W3C, ARIA Authoring Practices, patterns: https://www.w3.org/WAI/ARIA/apg/patterns/
- Nielsen Norman Group, response time limits:
  https://www.nngroup.com/articles/response-times-3-important-limits/
- Nielsen Norman Group, skeleton screens: https://www.nngroup.com/articles/skeleton-screens/
- Nielsen Norman Group, confirmation dialogs:
  https://www.nngroup.com/articles/confirmation-dialog/
- GOV.UK Design System, validation:
  https://design-system.service.gov.uk/patterns/validation/
- web.dev, Web Vitals: https://web.dev/articles/vitals
- Operator-level Cursor **frontend-design** user rules remain separate, unabsorbed
  authority for interactive frontend implementation work. This handbook MUST NOT
  duplicate or replace those rules; design stages reference them when relevant and leave
  them as operator-owned Cursor guidance.
