---
name: ext-paths-sync
description: 在当前设备上批量初始化、对齐并体检外部项目路径映射（ext-paths.yaml 与 ext-paths.local.yaml）。
disable-model-invocation: true
---

# 外部路径本机对齐与体检

配套脚本位于同级 `ext-paths` skill 目录的 [../ext-paths/scripts/ext_paths.py](../ext-paths/scripts/ext_paths.py)（下文记作 `<script>`，由本 `SKILL.md` 所在目录解析绝对路径）。运行命令时保持当前工作目录（CWD）在目标仓库内，或通过 `--repo-root <path>` 显式指定目标仓库根目录。

## 1. 运行全量体检

```bash
python <script> check
```

## 2. 输出状态清单并暂停

根据 `check` 的 JSON 输出，向用户汇总以下几类情况（无问题的类别可简述通过）：

- **`.gitignore` 检查**：若 `gitignore_ok` 为 `false`，询问用户是否将 `ext-paths.local.yaml` 写入 `.gitignore`。
- **待配置（`unmapped`）与失效路径（`missing_root`）**：列出项目名与说明，请用户逐一提供本机路径或确认记为 `null`（本机暂不存放）。
- **过期本机映射（`stale_local`）**：本机有记录但 `ext-paths.yaml` 已不存在，询问是否从本机清理（`unmap`）。
- **文档中未登记的引用（`unregistered_refs`）**：列出文件名、行号与别名，询问是补登记还是修正文档。
- **未被引用的条目（`unused_entries`）**：仅作提示，询问是否保留或移除（`remove`）。
- **已标记本机不存放（`unavailable`）**：简要列出，方便用户在新拉取项目后顺手补配。

若 `gitignore_ok` 为 `true` 且无待配置、失效、过期、未登记或需确认移除的项，直接报告结果并结束。否则**输出清单后立即停止本轮**，等待用户回复路径或确认处理项，本轮不修改任何文件。

## 3. 按确认写入并复检

- 若用户确认修复 `.gitignore`，将 `ext-paths.local.yaml` 追加至 `.gitignore`。
- 其余变更调用 `<script>` 执行对应子命令：
  - `map <name> "<local_path>"` / `map <name> --null`：绑定本机路径或标记不存放
  - `register <name> --desc "<简短说明>" [--path "<local_path>" | --null]`：补登记新项目
  - `unmap <name>`：清理过期本机映射
  - `remove <name>`：移除废弃项目

全部写入完成后，再次运行 `check` 复检，确认本次处理项均已消除。

## 完成标准

- 用户确认的每一项映射、登记、清理及 `.gitignore` 修复均已落盘。
- 复检 `check` 中本次处理项均已消除（仅剩用户明确保留或标记 `null` 的项），且 `gitignore_ok` 为 `true`。
