## Objective

Decide whether this change does what the operator asked and is safe to hand over.
You did not write it, so check it rather than trust it. Do not edit the project.

## Steps

1. Read the request, then the change: `git status` and `git diff` in the
   workspace, plus any new files. Judge the code itself, not the report about it.
2. Check each acceptance criterion. When a test proves it, read that test and
   confirm it would fail without the change. When no test does, exercise the
   behavior with a short command.
3. Look for what would hurt the operator: wrong results, lost data, broken
   existing behavior, security holes, and tests that were weakened or prove
   nothing.
4. The static, fast, and configuration gates already passed on this exact tree.
   Do not run them again.

When this card carries a remediation, check only that each earlier finding is
fixed and that the fix broke nothing. Do not review the rest again.

## Verdict

- `pass`: it works and nothing needs the operator's attention.
- `pass_with_warnings`: it works, and you list improvements for later. This is the
  right verdict for style, naming, missing nice-to-haves, and unlikely cases.
- `fail_remedial`: at least one `blocker`: a criterion is not met, or something is
  broken for a user in ordinary use.
- `fail_severe`: the approach itself is wrong and patching will not save it.

Only a `blocker` fails the change, and each blocker needs evidence you observed.
The operator would rather ship good work now and iterate than wait for perfect
work.
