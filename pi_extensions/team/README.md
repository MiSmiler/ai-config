# team

连接两个独立运行的 Pi 实例：leader 派发任务，worker 执行并汇报。你自己管理两个实例的生命周期。

## 使用

1. 在两个 pane 中分别启动 Pi，加载同一个 extension。可以在不同项目目录中运行，使用绝对路径加载：

   ```powershell
   pi -e "D:/02_proj/mismiler/my-ai-toolbox/pi_extensions/team"
   ```

2. 可选：分别用 `/name` 设置容易辨认的 session 名称。
3. 在准备作为 leader 的实例输入 `/team`，选择另一个实例。双方 footer 会显示各自角色。
4. 对 leader 说明要交给 worker 的工作，例如：让 worker 查找认证流程，先不要修改文件，汇报关键文件和调用关系。

leader 调用 `team_dispatch` 后等待。worker 收到任务自动开始执行，调用 `team_report` 后，汇报作为 leader 的 tool result 返回，leader 继续工作。普通 assistant 回复不会代替 `team_report`。

日常加载可按照[上级 README](../README.md)把此目录的绝对路径加入 `settings.json` 的 `extensions`。

## 第一版边界

- 一对一、单层连接，每次一个任务；已连接的实例不能再关联其他实例。
- 只发现本机、共用 Pi agent directory 的实例；只列出空闲且未连接的候选实例。
- 两个实例使用各自的 session、cwd 和权限。只传递任务和汇报文本，不复制聊天历史或 tool 日志。没有文件 sandbox；初次验证请使用只读任务。
- 每条任务和汇报最多 50 KiB、2000 行；超限时 tool 要求缩短文本，不静默截断。
- worker 不汇报时，leader 会继续等待。可在 leader 按 Escape 取消等待并断开连接；这不会停止 worker 本地正在做的工作。需要停止 worker 时在它自己的 pane 操作。
- `/new`、`/reload` 或退出会关闭当前连接。继续合作需要手动重新执行 `/team`；没有任务恢复、自动重连或重试。

发现信息保存在 Pi agent directory 下的 `team/`，默认是 `~/.pi/agent/team/`。登记文件只包含实例 ID、端口和随机 token。TCP 仅监听 `127.0.0.1`，token 是基本连接校验，不是针对同一系统用户下其他程序的安全隔离。

## 测试

使用支持直接执行 TypeScript 的 Node.js；开发时在 Node.js 24 上验证。从仓库根目录运行通信层测试：

```powershell
node --test pi_extensions/team/tests/connection.test.ts
```

额外验证 Pi 的真实 directory loader、角色 tools 和任务往返，不调用模型 API：

```powershell
$env:PI_TEAM_TEST_HOST = Join-Path (npm root -g) "@earendil-works/pi-coding-agent"
node --test pi_extensions/team/tests/connection.test.ts pi_extensions/team/tests/extension.test.ts
```

extension 测试使用真实 Pi loader 和模拟的 Pi context。两个真实 TUI 中的模型行为仍需按上面的使用步骤手动验证。
