---
name: setup-work-management
description: Add or refresh the Work state section in a project's AGENTS.md.
disable-model-invocation: true
---

# Set up work management

Add the standard work-state instructions to the target project's `AGENTS.md`. Assume parent instructions, skill discovery, and `.scratch` exclusion are already configured.

1. Identify the target project from the user's request or current project. Ask only if the target is ambiguous.
2. Read [project-instructions.md](references/project-instructions.md) and the project's `AGENTS.md`, if it exists.
3. Copy the reference's heading and body verbatim. Create `AGENTS.md` if absent; otherwise append the section or replace an existing `## Work state` section, preserving all other content. Leave an already matching section unchanged.
4. Briefly report whether the file was created, updated, or already current.

Modify only the target `AGENTS.md`. Do not inspect parent loading, configure discovery, change ignore rules, create work documents, or perform Git operations.
