# Interactive Architecture

A local tool with two modes. **Architecture** shows software as one zoomable diagram: open a component to see its parts, follow a value across components, and read the code behind any box or line. **Sketch** is a small editor for drawing your own boxes and arrows.

It has no dependencies and works on any repository. Each architecture is a JSON file. The one included here maps [Pancreator's workflow engine](architectures/pancreator-workflows.json).

## Run

Needs Node 22 or newer. From this folder:

```bash
node serve.js
```

Open http://localhost:4180. Use `--port` to change the port.

To open maps kept in another repository, name their folder. Repeat the option for more folders.

```bash
node serve.js --architectures ~/code/my-app/architectures
```

If two folders hold the same name, the first one wins, starting with the folder included here.

Switch modes at the top left. **Open** accepts files of either kind and switches to the right mode.

## Explore an architecture

The overview shows the **main path** with numbered cards and thick lines. Supporting components and lines are quieter. **Key** explains the shapes and lines, and can hide each kind of line.

| To                                  | Do this                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| Open or close a component           | Click its `+` or `−`, or double-click it                                                    |
| Inspect a component or a connection | Click it. Click a source reference to read the code                                         |
| Read a label that is not shown      | Point at its line                                                                           |
| Follow one value                    | Select a component, then **Trace back** or **Trace forward**. **Open one level** shows more |
| Walk through a prepared path        | Pick one under **Walk through it**; `←` and `→` step through it                             |
| Rearrange                           | Drag a component. **Save layout** writes the layout and view to the JSON file               |
| Undo your arrangement               | **Reset layout** arranges everything automatically                                          |
| Move around                         | Drag or scroll to pan, pinch or Ctrl/⌘-scroll to zoom                                       |
| Go back to the top                  | **Overview**, or `Home`                                                                     |

Other keys: `/` search, `0` fit, `Esc` leave a trace or flow.

## Draw a sketch

| To                      | Do this                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Add a shape             | Pick Box (`R`), Oval (`O`), Diamond (`D`) or Text (`T`), then click the canvas                                    |
| Connect shapes          | Pick Arrow (`A`), then drag between shapes or click two endpoints                                                 |
| Write a label           | Double-click a shape, or select it and press `Enter`. `Shift+Enter` adds a line                                   |
| Style it                | Select it and use the side pane, or right-click it                                                                |
| Select several shapes   | Drag over blank space. `Shift` adds shapes, `⌘A` selects all                                                      |
| Copy, duplicate, delete | `⌘C`, `⌘X` and `⌘V`, `⌘D`, `Delete`                                                                               |
| Undo, redo              | `⌘Z`, `⇧⌘Z`                                                                                                       |
| Move around             | Hold `Space` and drag, or scroll. Pinch or `⌘`-scroll to zoom                                                     |
| Keep it                 | The browser keeps a draft. **Save JSON** (`⌘S`) downloads the sketch; **Export SVG** downloads a picture to share |

On Windows and Linux, use `Ctrl` for `⌘`. Files saved by the original single-file Sketch app open here. A draft that is still in that app does not move over by itself: save it there as JSON first.

## Architecture files

Keep a map in the repository it describes, so the two change together. **Open** loads one from anywhere, but only files in a named folder can show source code.

```json
{
  "format": "interactive-architecture",
  "version": 1,
  "title": "Example",
  "source": { "root": "..", "commit": "abc1234" },
  "nodes": [
    {
      "id": "api",
      "kind": "interface",
      "label": "API",
      "refs": [{ "path": "app.py", "symbol": "create_app" }]
    },
    {
      "id": "db",
      "kind": "store",
      "label": "Database",
      "passthrough": true,
      "refs": [{ "path": "db.py", "symbol": "Database" }]
    }
  ],
  "edges": [
    {
      "id": "db>api",
      "from": "db",
      "to": "api",
      "kind": "data",
      "label": "rows",
      "carries": ["user"],
      "refs": [{ "path": "app.py", "text": "db.query(" }]
    }
  ],
  "flows": [{ "id": "read", "label": "Reading a user", "steps": ["db>api"] }]
}
```

- **Nodes** form a tree through `parent`. Kinds: `operation`, `decision`, `store`, `artifact`, `external`, `interface`. Optional details: `brief`, `description`, `inputs`, `outputs`, `fields`, `config`, `failures`, `dependencies`, `notes`.
- **Edges** connect the most detailed nodes. Kinds: `data`, `control`, `failure`, `dependency`. When a component is closed, its edges are drawn from its border and merged. Edges that run both ways between two components become one two-way line. An edge between two components that have parts only names that merged line.
- **The main path** at each level is the chain of components that the `flows` use most, or the longest chain when no flow passes there. Set `"supporting": true` on a node to keep it off that path.
- **Layout** is automatic. The file stores only the positions you changed. Positions saved for an older card size are ignored.
- **Tracing** follows `data` edges. `carries` lists the items on an edge, and a `passthrough` node hands items on unchanged, so tracing one column does not light up the whole table. In any other node, every output depends on every input.
- **Notes** are `finding`, `docs` (documentation differs from code) or `unverified`.
- **References** name a file and a `symbol`, a line of `text`, or both. The viewer finds that anchor each time, so ordinary edits do not break it.
- `source.root` is relative to the folder that holds the file.

A program can write these files directly. `validate` and `Graph` in `src/architecture/model.js` do not need a browser.

## Refresh or create a map

Run `/pan-map` in any host. With the name of a map, the agent brings that map up to date with the code. With a description, such as `/pan-map how an order is paid`, it draws a new one. It leaves the result uncommitted for you to review.

A map is written from reading the code, so no script can regenerate it. The two commands below find what to look at.

## Check

```bash
node changes.js
```

This compares the code with `source.commit`, the commit at which the map was last reviewed. It lists cited code that changed or is gone, and changed files next to it that the map does not cite, such as a new module. Code that only moved is not listed.

```bash
node check.js
```

This confirms that every component and connection cites a file and an anchor that still exist. `--fix` updates stored line numbers. `--stamp` does the same and, when there are no problems, sets `source.commit` to the current commit. Stamp a map only after you review it.

Both take map names and `--architectures <folder>`. Neither can tell whether a description is still true, and no repository gate runs them.

To test the tool itself:

```bash
node --test
```

## Code

| Path                                                | Role                                                        |
| --------------------------------------------------- | ----------------------------------------------------------- |
| `src/app.js`                                        | The shell: modes, files, zoom and shared keys               |
| `src/shared/`                                       | Camera, shape outlines, arrows, page helpers, design tokens |
| `src/architecture/model.js`                         | Format, validation, merging of lines, tracing, search       |
| `src/architecture/layout.js`, `grid.js`, `route.js` | Positions of boxes, lines and labels                        |
| `src/architecture/view.js`, `panel.js`              | Drawing and input; details                                  |
| `src/sketch/model.js`                               | Format, geometry and edits of a sketch                      |
| `src/sketch/render.js`, `inspector.js`              | Drawing; fields for the selection                           |
| `src/architecture/mode.js`, `src/sketch/mode.js`    | Connect each mode's parts to the shell                      |
| `serve.js`                                          | Local server                                                |
| `check.js`, `changes.js`                            | Reference checker; what changed since the last review       |
| `folders.js`, `git.js`                              | Finding maps; reading commits                               |
