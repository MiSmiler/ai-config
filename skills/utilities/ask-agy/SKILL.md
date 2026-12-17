---
name: ask-agy
description: Ask agy (Antigravity CLI) a read-only question or follow up on a previous answer. Use when the user names agy, or when web research, independent review, or extensive exploration benefits from a separate context.
---

# Ask agy

Handle simple questions directly unless the user asks for agy. Delegate only read-only work, never edits or further delegation. The script is not a sandbox.

## Prepare the question

- The script already tells Gemini to work read-only, avoid further delegation, and answer in the question's language. Send the task and any additional constraints without repeating those instructions.
- Describe the task in the user's language. Preserve their constraints and any explicitly requested skills or tools. Otherwise let Gemini choose how to investigate. For example, ask an agy question directly rather than naming a guide.
- Resolve references such as “the code we just wrote” into an absolute project path, scope, and original requirements. For independent review, omit your conclusions. Distinguish reviewing current source files from reviewing a specific diff. If the task requires a diff or execution, preserve that requirement.
- Send only the necessary context. Omit secrets, unrelated conversation history, and bulk logs or diffs.

## Ask once

The script selects Gemini 4 Neon (Medium) and leaves execution mode to agy. Run from the current working directory. Replace `<skill-dir>` with the absolute directory containing this file. Use `python` (or `python3`) and `agy` from PATH. Let the script enforce its 15-minute timeout. Omit the shell timeout or, if required, allow at least 960 seconds.

```bash
python -B "<skill-dir>/scripts/ask_agy.py" -- 'Question'
python -B "<skill-dir>/scripts/ask_agy.py" -r <conversation-id> -- 'Follow-up question'
```

Pass the question as one shell-quoted argument. Start fresh by default. For a follow-up, use the exact `Conversation` ID from the relevant result and send only the new question. Ask if the reference is ambiguous. If resumption fails, report it rather than silently starting over.

## Use the answer

Compare `Answer` and the optional `Activity` summary with the request. The summary groups observed tool calls, shortens targets, and marks failures and omissions. If the answer ends with a truncation notice, use the conversation ID to ask for missing details when needed. Decide whether any issue matters to the answer or warrants a follow-up. Preserve relevant evidence, links, and limitations. A denied command can end a turn without an answer. If a requested diff was unavailable or truncated, report that gap rather than treating a source review as a clean change review.

If the script fails, report the error without retrying, changing permissions, or falling back to raw CLI output.
