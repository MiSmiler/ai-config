# mattpocock

Skills forked from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT, see [LICENSE](./LICENSE)).

| Skill | Upstream path | Base commit |
| --- | --- | --- |
| [writing-for-agents](./writing-for-agents/SKILL.md) | `skills/productivity/writing-for-agents` | `4ae2317` |
| [grill-me-matt](./grill-me-matt/SKILL.md) | `skills/productivity/grill-me` | `d1478fc` |
| [grilling](./grilling/SKILL.md) | `skills/productivity/grilling` | `d1478fc` |
| [grill-with-docs](./grill-with-docs/SKILL.md) | `skills/engineering/grill-with-docs` | `d1478fc` |
| [domain-modeling](./domain-modeling/SKILL.md) | `skills/engineering/domain-modeling` | `d1478fc` |

## Keeping a fork in sync

Keep forks verbatim where possible, minus `agents/openai.yaml` (plugin metadata for Codex and Claude Code). Record any local changes below so a later sync can preserve them.

```sh
diff -r <upstream>/skills/productivity/writing-for-agents \
        skills/mattpocock/writing-for-agents
```

After updating a fork, refresh its base commit in the table above.

## Local changes

- **`grill-me-matt`** renames the upstream `grill-me` skill to `grill-me-matt` (directory and `name` frontmatter); everything else is verbatim from upstream.
- **`domain-modeling`** tracks terms and decisions during discussion but writes only user-confirmed changes. During grilling, it also waits for confirmation of shared understanding.
