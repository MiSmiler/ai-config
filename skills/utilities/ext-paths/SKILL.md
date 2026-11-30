---
name: ext-paths
description: ext:// 外部路径解析与登记。遇到 ext:// 引用，或需在文档中记录本机外部目录时使用。
---

# 外部路径引用（`ext://`）

仓库根目录的 `ext-paths.yaml`（git 追踪）记录外部项目别名与说明，`ext-paths.local.yaml`（git 忽略）记录本机绝对路径映射。

配套脚本位于本 skill 目录的 [scripts/ext_paths.py](./scripts/ext_paths.py)（下文记作 `<script>`，由本 `SKILL.md` 所在目录解析绝对路径）。运行命令时保持当前工作目录（CWD）在目标仓库内，或通过 `--repo-root <path>` 显式指定目标仓库根目录。

## 1. 解析 `ext://` 路径

运行解析命令获取本机绝对路径与磁盘状态：

```bash
python <script> resolve ext://<name>[/<subpath>]
```

按返回的 `status` 处理：

- **`ok`**：直接使用 `resolved_path` 访问目标。
- **`unavailable`**：该项目在本机已标记为 `null`（暂不存放），直接告知用户本机未存放该项目并跳过访问；若用户改口提供了路径，再执行 `map` 更新。
- **`unmapped` / `missing_root`**：告知用户本机尚未映射或原路径已失效，询问当前设备的实际路径（或确认本机暂不存放），等待用户回复后再执行对应 `map` 命令：
  - 用户提供路径：`python <script> map <name> "<local_path>"`
  - 用户确认本机暂不存放：`python <script> map <name> --null`
- **`missing_subpath`**：项目根目录存在但子路径不存在，告知用户缺失路径；若需定位正确文件，再列举根目录下的相关子目录。
- **`unregistered`**：提示该别名未在 `ext-paths.yaml` 登记，经用户确认后执行第 2 节登记。

## 2. 登记新外部项目

在文档中需要引用新的本机外部目录时，先登记再以 `ext://<name>`（或 `ext://<name>/<相对路径>`）写入文档：

```bash
python <script> register <name> --desc "<简短说明>" --path "<local_path>"
```

- 别名 `<name>` 以项目根目录为单位登记（命名格式由脚本校验）。
- 若目标目录当前不在本机，将 `--path "..."` 替换为 `--null`。

## 完成标准

- **解析分支**：访问外部目录前已通过 `resolve` 取得 `status=ok` 的 `resolved_path`；非 `ok` 时已按对应状态向用户说明，并在用户确认后完成映射更新。
- **登记分支**：写入文档的外部引用均为 `ext://<name>` 形式，且已在 `ext-paths.yaml` 中登记。
