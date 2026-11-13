# team

让两个独立的 Pi 实例协作：leader 派发任务并等待结果，worker 执行并汇报。实例的启动、退出和 session 切换由你手动管理。

## 使用

1. 在终端中在两个 pane 或两个 tab 中分别启动 Pi，加载此 extension：

   ```powershell
   pi -e "D:/02_proj/mismiler/my-ai-toolbox/pi_extensions/team"
   ```

2. 在一个空闲实例输入 `/team:leader`，开始等待 worker，不设等待超时。
3. 在另一个空闲实例输入 `/team:worker` 连接；连接最多等待 3 秒，失败后可手动再试。
4. 正常告诉 leader 要委派什么工作。worker 会自动执行，leader 收到汇报后继续。

同机一次只支持一组 team。`/team:disconnect` 停止等待或解除连接；断开、换 session 或 reload 后，双方都要重新执行角色 command。

委派任务尚未完成时，在任一方按 Escape 会同时取消双方的当前执行，但保留配对。普通执行失败仍交由 leader 处理。`/team:disconnect` 只解除连接，不停止对方的本地执行。

长期加载方式见[上级 README](../README.md)。

## 开发

- `index.ts`：Pi commands、tools 和角色切换。
- `connection.ts`：连接管理与通信。
- `role-prompts/`：leader 和 worker 的角色 prompt，修改后通过 `/reload` 生效。
- `tests/`：通信、extension 和 runtime 测试。

在仓库根目录运行测试（Node.js 24，不调用外部模型 API）：

```powershell
$env:PI_TEAM_TEST_HOST = Join-Path (npm root -g) "@earendil-works/pi-coding-agent"
node --test --test-concurrency=1 "pi_extensions/team/tests/*.test.ts"
```
