---
name: ext-paths
description: ext:// 外部路径解析与登记。遇到 ext:// 引用，或需在文档中记录本机外部目录时使用。
---

# 外部路径引用（`ext://`）

仓库根目录的 `ext-paths.yaml`（git 追踪）记录外部项目别名与说明，`ext-paths.local.yaml`（git 忽略）记录本机绝对路径映射。

只读脚本位于本 skill 目录的 [scripts/ext_paths.py](./scripts/ext_paths.py)（下文记作 `<script>`，由本 `SKILL.md` 所在目录解析绝对路径），仅用于解析与校验；YAML 的新增、修改和删除由 agent 直接编辑文件完成。运行命令时保持当前工作目录（CWD）在目标仓库内，或通过 `--repo-root <path>` 显式指定目标仓库根目录。

## 1. 解析 `ext://` 路径

运行解析命令获取本机绝对路径与磁盘状态：

```bash
python <script> resolve ext://<name>[/<subpath>]
```

按返回的 `status` 处理：

- **`ok`**：直接使用 `resolved_path` 访问目标。
- **`unavailable`**：该项目在本机已标记为 `null`（暂不存放），告知用户本机未存放该项目并跳过访问；若用户改口提供了路径，直接编辑 `ext-paths.local.yaml` 更新并运行 `resolve` 校验。
- **`unmapped` / `missing_root`**：告知用户本机尚未映射或原路径已失效，询问当前设备的实际绝对路径（或确认本机暂不存放），等待用户回复后再直接编辑 `ext-paths.local.yaml` 写入路径或 `null`；编辑完成后运行 `python <script> resolve ext://<name>` 校验（配置路径期望 `ok`，标记 `null` 期望 `unavailable`）。
- **`missing_subpath`**：项目根目录存在但子路径不存在，告知用户缺失路径；若需定位正确文件，再列举根目录下的相关子目录。
- **`unregistered`**：提示该别名未在 `ext-paths.yaml` 登记，经用户确认后执行第 2 节登记。

## 2. 登记新外部项目

在文档中需要引用新的本机外部目录时，先完成登记，再以 `ext://<name>`（或 `ext://<name>/<相对路径>`）写入文档：

1. 直接编辑 `ext-paths.yaml`，新增 `<name>: <简短说明>`（以项目根目录为单位登记）。
2. 直接编辑 `ext-paths.local.yaml`，新增 `<name>: '<本机绝对路径>'`（本机暂不存放时写 `<name>: null`）。
3. 若首次创建 `ext-paths.local.yaml`，同时确保 `.gitignore` 已包含 `ext-paths.local.yaml`。
4. 运行 `python <script> resolve ext://<name>` 校验（配置路径期望 `ok`，标记 `null` 期望 `unavailable`）。

## 3. YAML 格式约定

- 保持扁平单行 `name: value`，每条独立成行，键名唯一且无缩进。
- 别名 `<name>` 以字母或数字开头和结尾，仅包含字母、数字、`.`、`_`、`-`。
- `ext-paths.yaml` 的值为非空单行说明；含 `: `、`#` 等特殊字符时用单引号 `'...'` 包裹。
- `ext-paths.local.yaml` 的值为单引号包裹的本机绝对路径（如 `my-repo: 'D:\proj\my-repo'`，单引号可原样保留 Windows 反斜杠）或 `null`。
- 仓库尚无对应文件时可直接新建，首行可附简短注释（如 `# 外部项目路径注册表（git 追踪）` / `# 本机外部路径映射（git 忽略，各设备独立维护）`）。

## 完成标准

- **解析分支**：访问外部目录前已通过 `resolve` 取得 `status=ok` 的 `resolved_path`；非 `ok` 时已按对应状态向用户说明，并在用户确认后完成文件编辑与 `resolve` 校验。
- **登记分支**：写入文档的外部引用均为 `ext://<name>` 形式，已在 `ext-paths.yaml` 与 `ext-paths.local.yaml` 落盘，`.gitignore` 已忽略 `ext-paths.local.yaml`，且 `resolve ext://<name>` 校验通过。
