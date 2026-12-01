---
name: ext-paths-sync
description: 在当前设备上批量初始化、对齐并体检外部项目路径映射（ext-paths.yaml 与 ext-paths.local.yaml）。
disable-model-invocation: true
---

# 外部路径本机对齐与体检

只读脚本位于同级 `ext-paths` skill 目录的 [../ext-paths/scripts/ext_paths.py](../ext-paths/scripts/ext_paths.py)（下文记作 `<script>`，由本 `SKILL.md` 所在目录解析绝对路径），仅用于体检与解析；YAML 与 `.gitignore` 的变更由 agent 直接编辑文件完成。运行命令时保持当前工作目录（CWD）在目标仓库内，或通过 `--repo-root <path>` 显式指定目标仓库根目录。

## 1. 运行全量体检

```bash
python <script> check
```

## 2. 输出状态清单并暂停

根据 `check` 的 JSON 输出，向用户汇总以下几类情况（无问题的类别可简述通过）：

- **`.gitignore` 检查**：若 `gitignore_ok` 为 `false`，询问用户是否将 `ext-paths.local.yaml` 写入 `.gitignore`。
- **待配置（`unmapped`）与失效路径（`missing_root`）**：列出项目名与说明，请用户逐一提供本机绝对路径或确认记为 `null`（本机暂不存放）。
- **过期本机映射（`stale_local`）**：本机有记录但 `ext-paths.yaml` 已不存在，询问是否从 `ext-paths.local.yaml` 清理。
- **文档中未登记的引用（`unregistered_refs`）**：列出文件名、行号与别名，询问是补登记还是修正文档。
- **未被引用的条目（`unused_entries`）**：仅作提示，询问是否保留或从两份 YAML 中移除。
- **已标记本机不存放（`unavailable`）**：简要列出，方便用户在新拉取项目后顺手补配。

若 `gitignore_ok` 为 `true` 且无待配置、失效、过期、未登记或需确认移除的项，直接报告结果并结束。否则**输出清单后立即停止本轮**，等待用户回复路径或确认处理项，本轮不修改任何文件。

## 3. 按确认直接编辑并复检

按用户确认直接编辑对应文件（尚无文件时可直接新建）：

- `.gitignore`：追加 `ext-paths.local.yaml`。
- `ext-paths.yaml`：补登记 `<name>: <简短说明>`，或删除废弃条目。
- `ext-paths.local.yaml`：写入 `<name>: '<本机绝对路径>'` 或 `<name>: null`，或删除过期/废弃条目。

格式要点：保持扁平单行 `name: value`（无缩进与重复 key）；别名首尾为字母或数字，仅含字母、数字、`.`、`_`、`-`；`ext-paths.yaml` 说明非空，`ext-paths.local.yaml` 绝对路径用单引号 `'...'` 包裹以原样保留 Windows 反斜杠。

全部编辑完成后，再次运行 `python <script> check` 复检，确认无校验报错且本次处理项均已消除。

## 完成标准

- 用户确认的每一项映射、登记、清理及 `.gitignore` 修复均已落盘。
- 复检 `check` 无校验报错，本次处理项均已消除（仅剩用户明确保留或标记 `null` 的项），且 `gitignore_ok` 为 `true`。
