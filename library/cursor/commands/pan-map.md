Refresh or create an interactive architecture map, a zoomable diagram of how this software works. `$ARGUMENTS` holds an optional map name or path, an optional `--worktree <name>`, and what a new map should show. Take the map from the code, not from its documentation.

1. Read `{{PANCREATOR_HARNESS_PATH}}AGENTS.md`. Then run `{{PANCREATOR_PAN_COMMAND}} governance card --mode unbound --worktree <name>` and read the card it writes in full. Omit `--worktree <name>` when the operator names no worktree. When present, do all the work below in that worktree. Do not generate a second card for this session.
2. Read "Architecture files" and "Check" in `{{PANCREATOR_HARNESS_PATH}}utilities/interactive-architecture/README.md`. The commands below are in that folder. Run them with `node` and an absolute path.
3. List the existing maps with `git grep --untracked -l '"format": *"interactive-architecture"' -- '*.json'`. When `$ARGUMENTS` names one, refresh it. When it describes something no map covers, create a map. When it is empty, refresh the only map; ask which one when there are several, and ask what to draw when there is none.
4. To refresh a map, run `changes.js <map> --architectures <folder>`. It lists the cited code that changed or is gone since the last review, and the changed files that the map does not cite.
   - Read the code behind every entry. Correct each component, connection, note and flow that is no longer true, and remove what is gone.
   - Read the uncited files too. Add a component when one plays a part at the level the map shows.
   - Check each value the map states, such as a limit, a version or a default. No command checks these.
   - When the map has no usable `source.commit`, review all of it.
   - Keep ids, saved positions and wording that are still right, so that the diff shows only what changed.
5. To create a map, write `<name>.json` in the folder that already holds maps, or in `architectures/` at the repository root.
   - Trace the main path through the code first. Give the top level five to nine components, and put the detail inside them.
   - Connect the most detailed components. Set `carries` and `passthrough` so that tracing one value does not light up everything.
   - Add a flow for each question the map should answer. The flows set the main path.
   - Cite the code for every component and connection. Mark a claim that you could not confirm with an `unverified` note.
6. Run `check.js <map> --architectures <folder> --fix`. Correct every problem it reports. When all of the map is reviewed, run the same command with `--stamp` in place of `--fix`. That records the commit the next refresh starts from. Do not stamp a map that you reviewed in part.
7. Start `serve.js --architectures <folder>` in the background and open the map in a browser when the host has one. Confirm that it opens, that the labels are readable, and that each flow you changed runs from start to end. Then stop the server.
8. Do not commit or push. Report what changed in the map, what you could not confirm, and any fault that you found in the code itself. Give the command that opens the map: `node {{PANCREATOR_HARNESS_PATH}}utilities/interactive-architecture/serve.js --architectures <folder>`.
