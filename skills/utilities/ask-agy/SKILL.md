---
name: ask-agy
description: Ask agy (Antigravity CLI) a read-only question or follow up on a previous answer. Use when the user names agy, or when web research, independent review, or extensive exploration benefits from a separate context.
---

# Ask agy

Handle simple questions directly unless the user asks for agy. Delegate only read-only work, never edits or further delegation. The script is not a sandbox.

## Prepare the question

- Keep the user's language, intent, constraints, and any named agy skill or tool. Let agy choose how to investigate.
- Resolve references such as “the code we just wrote” into an absolute project path, scope, and original requirements. For independent review, omit your conclusions. When the scope is just named source files, request a static review with `read_file` and no shell commands: a denied command can end the turn without an answer. If the task requires a diff or execution, preserve that requirement and report any gaps.
- Send only the necessary context. Omit secrets, unrelated conversation history, and bulk logs or diffs.

## Ask once

Run from the current working directory. Replace `<skill-dir>` with the absolute directory containing this file. Use `python` (or `python3`) and `agy` from PATH. Let the script enforce its 15-minute timeout. Omit the shell timeout or, if required, allow at least 960 seconds.

```bash
python -B "<skill-dir>/scripts/ask_agy.py" -- 'Question'
python -B "<skill-dir>/scripts/ask_agy.py" -r <conversation-id> -- 'Follow-up question'
```

Pass the question as one shell-quoted argument. Start fresh by default. For a follow-up, use the exact `Conversation` ID from the relevant result and send only the new question. Ask if the reference is ambiguous. If resumption fails, report it rather than silently starting over.

## Use the answer

Compare `Answer` and the optional `Activity` summary with the request. The summary groups observed tool calls, shortens targets, and marks failures and omissions. Decide whether any issue matters to the answer or warrants a follow-up. Preserve relevant evidence, links, and limitations. An unexamined change is not a clean review.

If the script fails, report the error without retrying, changing permissions, or falling back to raw CLI output.
