# Work documents

## Files and references

Store Plans in `.scratch/plans/` and Tickets in `.scratch/tickets/`, relative to the project root. Create directories only when needed. Use descriptive, stable Markdown filenames such as `product-page.md` or `hero-illustration.md`; no numbering scheme or branch mirror is required.

Use only the document types needed for the current work. A Plan may have no Tickets, and a Ticket may stand alone. When useful, link related documents directly; an index or status database is unnecessary.

Resolve relative links from the containing document. For code references, prefer a file path and symbol name to a line number. Make references usable by the receiving agent, including a repository location when a path would otherwise be ambiguous.

Write the smallest readable document that supports continuation. Use short prose, lists, and headings as needed rather than filling a fixed template. Omit empty sections and generic advice. Add ownership, dependencies, or verification instructions only when they affect the work. An unresolved question should identify the decision or investigation still needed, not imply a settled requirement.

## Plan

A Plan organizes the continued pursuit of one confirmed goal. It is not a project-wide roadmap or a collection of possible future work.

Convey:

- The goal and any scope boundary needed to interpret it.
- The current route: meaningful sequence, dependencies, or consequential choices.
- The current position and next useful action.

Plan only as far as current knowledge supports. An investigation or decision point can be the next action; an uncertain later phase does not need invented detail.

A step may be executed directly or reference a Ticket. Do not turn every step into a Ticket. Keep detailed assignment requirements and results in the Ticket; the Plan needs only enough information to coordinate continuation.

## Ticket

A Ticket is one independently transferable piece of work, including implementation, investigation, experimentation, asset creation, or another deliverable. It is not defined by commit count and has no main/sub hierarchy.

Convey:

- The expected result.
- The inputs and non-obvious constraints needed to begin.
- How completion can be recognized or checked.

These are information requirements, not mandatory headings. A small assignment may need only a few sentences. Reference broader context without requiring the recipient to reconstruct the assignment from other documents.

Include an implementation approach only when it is an agreed constraint or necessary context. Otherwise leave the executor room to choose. For exploratory work, define the question and the expected findings rather than requiring a predetermined answer.

For a handoff, state where the deliverable belongs and ask the recipient to record the result, relevant verification, and remaining issues in this Ticket. Add current progress and a continuation point when handing over work already in progress. The receiving agent should not need this skill to understand or complete the assignment.

## Information ownership

The Plan is the source for the goal's overall progression. The Ticket is the source for its assignment and result. Delivered software facts and lasting maintenance knowledge belong in the code repository.

Cross-reference these sources instead of maintaining copies. A Plan can say an asset is ready for integration without repeating its Ticket's specifications or verification details. This division does not require a Plan or a Ticket where none is otherwise useful.
