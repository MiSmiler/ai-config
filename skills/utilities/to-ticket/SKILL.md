---
name: to-ticket
description: Turn a specified task from the current conversation into a standalone Markdown ticket for another agent.
disable-model-invocation: true
---

# To ticket

Prepare one task for another agent to execute in a separate session. Write the ticket; do not execute the task or launch another agent.

## 1. Identify the assignment

Use the user's invocation and the conversation to identify the specific work being delegated, not the whole conversation or project. Ask if the intended task or a critical requirement is unclear.

## 2. Extract only what the recipient needs

Convey:

- The expected deliverable.
- Necessary inputs, context, and constraints.
- How completion can be recognized or checked.

Add existing progress, relevant decisions and their brief rationale, or output locations only when needed to perform the task. Use unambiguous file references; include repository or branch information when it affects execution. For code references, prefer file paths and symbol names over line numbers.

Preserve confirmed requirements faithfully. Distinguish open questions from decisions, and report existing verification accurately. Leave implementation choices open unless an approach is already a confirmed constraint. For exploratory work, specify the question and expected findings rather than inventing an answer.

Describe the capabilities the task requires without assuming the recipient has the current agent's tools or limitations. The ticket must make sense without this conversation or this skill.

## 3. Write the ticket

Write `.scratch/<descriptive-task-name>.md` in the target project, creating the directory if needed. Use an unused, descriptive kebab-case filename unless the user requests updating an existing ticket. Ask if the target project is ambiguous.

Use short prose, lists, and headings only where useful. Include information that changes how the recipient executes or judges the work; link to sources the recipient can access instead of repeating them. When a source is inaccessible to the recipient, include the essential information in the ticket or state the required access as a prerequisite. Omit discussion transcripts, generic advice, empty sections, and speculative requirements.

Before finishing, verify:

- The recipient can locate the work and identify the prerequisites needed to start.
- Every confirmed requirement is covered directly or through an explicit, accessible reference.
- The recipient has enough information to carry out the assignment and determine whether the deliverable meets all confirmed requirements.

Resolve essential gaps first. Then remove any passage whose removal would leave execution or acceptance unaffected. Stop once these checks pass.

## 4. Return the entry point

Return the ticket path with a brief description of the assignment. Create no supporting workflow files, change no project instructions, and perform no Git operations.
