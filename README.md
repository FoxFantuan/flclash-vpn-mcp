# flclash-vpn-mcp

把本机 FlClash（mihomo 内核）的代理能力暴露给 AI agent 的 MCP Server。

解决一个具体问题：**VPN 明明开着，AI 的 `curl / git / pip / npm` 还是超时或龟速。**
因为 FlClash 只改了 Windows 系统代理，而 agent 的每条 Shell 命令都是独立进程，不读系统代理。
这个 MCP 让 AI 能自己发现"该上代理了"、测出代理和直连谁更快，并拿到可直接粘贴的代理命令前缀。

零第三方依赖：只用 Node 18+ 内置模块和系统自带 `curl.exe`。适用于 Windows + FlClash。

## 工具

| 工具 | 作用 | 是否改动你的网络状态 |
| --- | --- | --- |
| `vpn_autofix` | 一次调用：探测本地代理端口 → 直连与代理并行测速 → 给出"走哪条链路"的结论 + 代理环境变量前缀 | 否 |
| `vpn_status` | 全局诊断：进程、代理端口、系统代理、Clash API、出站模式、当前节点、经代理/直连出口 IP | 否 |
| `vpn_proxy_env` | 返回代理端点、PowerShell/bash 环境变量前缀，以及 curl/git/pip/npm/wget 的显式 `--proxy` 参数 | 否 |
| `vpn_speed_test` | 针对指定 URL 对比直连与代理下载速度 | 否 |
| `vpn_select_fastest` | 对策略组测延迟 + 带宽复测，切换到最快的节点 | 是（需要 Clash API） |
| `vpn_list_nodes` | 列出策略组与节点，可选延迟测速 | 否 |
| `vpn_set_mode` | 切换出站模式：rule / global / direct | 是（需要 Clash API） |
| `vpn_enable_api` | 在 FlClash 覆写配置中开启 external-controller（Clash API），让换节点/切模式可用 | 是（需先完全退出 FlClash） |

## 安装

要求：Node.js 18+、本机运行 FlClash、Windows（依赖 `tasklist` / `reg` / `curl.exe`）。

```powershell
git clone https://github.com/FoxFantuan/flclash-vpn-mcp.git
```

然后在 MCP 客户端（Trae、Claude Code、Cursor 等）的配置里加上：

```json
{
  "mcpServers": {
    "flclash-vpn": {
      "command": "node",
      "args": ["C:\\path\\to\\flclash-vpn-mcp\\index.js"]
    }
  }
}
```

重启客户端即可生效。不需要 `npm install`。

## 配置

所有配置都有默认值，直接跑就能用。可选配置方式（优先级：环境变量 > `config.json` > 默认值）：

- 环境变量：`FLCLASH_API`、`FLCLASH_SECRET`、`FLCLASH_PROXY_PORT`
- 或复制 `config.example.json` 为 `config.json` 后修改

`config.json` 已在 `.gitignore` 中，不会被提交。`vpn_enable_api` 会自动把生成的 Clash API 地址和 secret 写入它。

关于 Clash API：FlClash 默认不开启 external-controller，所以换节点、切模式类工具默认不可用；
诊断、测速、给命令加代理前缀不受影响。需要时完全退出 FlClash，调用 `vpn_enable_api`，再启动 FlClash 即可（会先备份 FlClash 配置文件）。

## 为什么 AI 会"主动"用这个 MCP

MCP Server 不只是列出一堆工具，还会在 `initialize` 时通过 `instructions` 字段注入一段全局指引，
把触发条件写成可观测的信号（如 `SSLEOFError`、`certificate verify failed`、pip 卡在 Collecting、镜像源 403 等），
并明确默认策略：**先直连，直连慢或报错才上代理**，且 `vpn_autofix` 是第一步、不要靠反复重试或换镜像掩盖网络问题。

工具描述同样按"信号 → 动作"来写，确保模型在遇到外网下载失败时能把它们和这个 MCP 关联起来。

## 自测

```powershell
node selftest.js
```

会通过 stdio 启动 MCP，依次调用 `initialize`、`tools/list` 和几个只读/测速工具，打印人类可读输出。

## 已知边界

- 仅 Windows 实现（进程检测用 `tasklist`，系统代理读注册表，测速用 `curl.exe`）
- `vpn_status` 较慢（约 10–20 秒），下载失败时优先用 `vpn_autofix`
- FlClash 处于规则模式时，被判定直连的域名不会走代理；可用 `vpn_set_mode` 临时切 global 排查
- 清华等国内镜像源与代理互斥：代理开启时清华源会返回 403

## License

MIT
