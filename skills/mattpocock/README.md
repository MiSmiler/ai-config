# mattpocock

Skills forked from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT, see [LICENSE](./LICENSE)).

| Skill | Upstream path | Base commit |
| --- | --- | --- |
| [writing-for-agents](./writing-for-agents/SKILL.md) | `skills/productivity/writing-for-agents` | `4ae2317` |
| [grill-me-matt](./grill-me-matt/SKILL.md) | `skills/productivity/grill-me` and `skills/productivity/grilling` | `d1478fc` |

## Keeping a fork in sync

Keep forks verbatim where possible, minus `agents/openai.yaml` (plugin metadata for Codex and Claude Code, unused by pi). Record any local changes below so a later sync can preserve them.

```sh
diff -r <upstream>/skills/productivity/writing-for-agents \
        skills/mattpocock/writing-for-agents
```

After updating a fork, refresh its base commit in the table above.

## Local changes

- **`grill-me-matt`** renames the upstream `grill-me` skill to `grill-me-matt` (directory and `name` frontmatter), keeps the rest of the upstream `grill-me` frontmatter, and replaces its Skill tool call with the upstream `grilling` body. Compare each part against its own upstream file when syncing. The fact-finding paragraph uses the available tools directly instead of requiring a sub-agent.
