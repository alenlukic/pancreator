## Objective

Write a plan the operator can approve in one read and an implementer can start
from. The work is iterative: plan the version worth shipping first, not every
version that could follow.

## Steps

1. Read the request, then the code it touches. Read only what the plan depends
   on. Do not edit anything.
2. Choose the simplest design that fits the existing code. Name the interfaces
   the change adds or alters, with their inputs, outputs, and errors.
3. Write acceptance criteria for the behavior the request asks for. Three to
   eight usually cover it. Add none for behavior nobody asked for.
4. List the tests that matter: the main paths, and the failures that are likely
   or costly.
5. Settle open questions yourself from the request and the code, and record each
   one in `assumptions`. The operator corrects them at approval.

When the card carries operator feedback on an earlier plan, change what the
feedback names and keep the rest.

## Output

Report `blocked` only when no sensible assumption exists, or when the request is
several independent projects that need separate plans. Say which.
