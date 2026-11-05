---
name: work-management
description: Maintain minimal Plans and Tickets for cross-session work. Use when organizing multi-session work, resuming a Plan or Ticket, preparing a handoff, or pausing or completing documented work.
---

# Work management

Help work continue correctly across sessions while keeping temporary documentation small. Follow the project's approval rules; this skill does not grant permission to implement proposals, run commands, or perform Git operations.

## 1. Decide whether anything needs to be saved

Start with the current goal and confirmed scope. Work that can finish in the current conversation usually needs no document. Multiple steps, a long discussion, or several affected files are not sufficient reasons to create one.

Save information when another session will need it to continue, an independent piece of work needs handoff or deferral, or a goal needs a persistent progression plan. Honor an explicit request for a Plan or Ticket.

If no saved state is needed, continue the task normally. Producing no document is a valid outcome.

## 2. Resume or choose the smallest useful document

Use the project root identified by its `Work state` instructions. If the target project is ambiguous, ask before writing.

Look for existing documents relevant to the current goal in `.scratch/plans/` and `.scratch/tickets/`. Inspect likely matches rather than loading every document or exploring unrelated scratch data. Resume existing work instead of recreating its plan or tickets. Saved documents provide context, not new authorization; use the current conversation to resolve stale instructions and ask about consequential conflicts.

Before creating or maintaining a document, read [work-documents.md](references/work-documents.md) for file conventions and the relevant document type. Choose only what the work needs.

Identify useful handoff boundaries proactively: a distinct deliverable, a different capability, or work that must continue later. Routine decomposition within confirmed scope can be documented under the project's work-state authorization. Bring scope changes and important choices to the user before treating them as commitments.

## 3. Maintain state at meaningful transitions

Update existing documents when a consequential decision is confirmed, the actual route changes, a blocker appears, or work is about to pause, change hands, or finish. Avoid turning the conversation into a running transcript.

Before retaining information, check:

- Will it affect later execution or judgment?
- Does it need to survive this conversation?
- Can the next agent reliably obtain it from code, artifacts, or existing documentation instead?

Keep only what earns its place. Link to existing sources rather than restating them. Preserve a decision's brief rationale when it prevents likely rework or a repeated mistake. Remove superseded information rather than accumulating update logs.

After editing, check that the document still expresses confirmed intent, exposes relevant uncertainty, and contains enough context for the next action. Remove material whose absence would not affect continuation.

## 4. Hand off or leave results

For an independent assignment, use its Ticket as the handoff. For continuation of the same work, update the existing Plan or Ticket rather than creating a separate handoff document.

Ensure an agent without this skill or the prior conversation can find the inputs, understand the assignment, and determine what result to leave. Link background material as needed, but keep the actual assignment explicit. Include a repository location or branch when it affects where work must happen.

In conversation, point the user to the entry document and identify the capability needed next. The user selects and starts the next agent; this workflow does not require automatic dispatch or concurrent execution.

At interruption, leave the current position, unfinished work, and a practical continuation point. At completion, leave the result location, relevant verification, and remaining issues in the original document. Report verification as actually performed, including any checks still needed.

## 5. Receive and close out

When receiving results, determine whether they can be used, need follow-up, or require a user decision. Ask the user where their judgment is necessary; do not add a mandatory approval ceremony for every task. Update a related Plan's continuation point without copying the Ticket's details.

Completion is not immediate deletion. Keep a document while results await integration, a needed judgment is pending, or another session still needs its context.

Clean up a Plan or Ticket once the work is complete or explicitly abandoned, no continuation depends on it, and any still-needed information has a suitable home. Put lasting software knowledge in the appropriate project files under the normal approval rules before relying on those files as its replacement. If that transfer is still pending, retain the work document.

Limit cleanup to the relevant work documents. Leave unrelated `.scratch` data and deliverables alone. No archive, final report, commit sequence, or history rewrite is required by this workflow. Briefly tell the user what finished, what remains, and where to continue if needed.
