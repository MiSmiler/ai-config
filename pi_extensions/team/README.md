# team

让两个独立的 Pi 实例协作：leader 派发任务并等待结果，worker 执行并汇报。实例的启动、退出和 session 切换由你手动管理。

## 使用

1. 在终端中在两个 pane 或两个 tab 中分别启动 Pi，加载此 extension：

   ```powershell
   pi -e "D:/02_proj/mismiler/my-ai-toolbox/pi_extensions/team"
   ```

2. 两个实例空闲时，在准备作为 leader 的实例输入 `/team`，选择另一个作为 worker。
3. 正常告诉 leader 要委派什么工作。worker 会自动执行，leader 收到汇报后继续。

目前只支持一对一连接。worker 换 session 后需要重新连接；在 leader 按 Escape 只取消等待，不会停止 worker。

长期加载方式见[上级 README](../README.md)。

## 开发

- `index.ts`：Pi commands、tools 和角色提示。
- `connection.ts`：实例发现与通信。
- `tests/`：通信、extension 和 runtime 测试。

在仓库根目录运行测试（Node.js 24，不调用外部模型 API）：

```powershell
$env:PI_TEAM_TEST_HOST = Join-Path (npm root -g) "@earendil-works/pi-coding-agent"
node --test "pi_extensions/team/tests/*.test.ts"
```
