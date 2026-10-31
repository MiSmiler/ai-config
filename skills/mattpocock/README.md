# mattpocock

Skills forked from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT, see [LICENSE](./LICENSE)).

| Skill | Upstream path | Base commit |
| --- | --- | --- |
| [writing-for-agents](./writing-for-agents/SKILL.md) | `skills/productivity/writing-for-agents` | `4ae2317` |

## Keeping a fork in sync

Each fork is a verbatim copy of its upstream folder, minus `agents/openai.yaml` (plugin metadata for Codex and Claude Code, unused by pi). Keep it verbatim so a later sync is a plain diff; record any local change in this table's section below, and expect that file to show up in every future diff.

```sh
diff -r <upstream>/skills/productivity/writing-for-agents \
        skills/mattpocock/writing-for-agents
```

After updating a fork, refresh its base commit in the table above.

## Local changes

None.
