<div align="center">

# Rebut

[![npm version](https://img.shields.io/npm/v/rebut-mcp)](https://www.npmjs.com/package/rebut-mcp)
[![npm downloads](https://img.shields.io/npm/dm/rebut-mcp)](https://www.npmjs.com/package/rebut-mcp)
[![MIT license](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/abruption/rebut/blob/main/LICENSE)

**默认本地运行的独立代码审查 MCP，可选 Cloudflare Worker。**

[한국어](README.md) · [English](README.en.md) · **简体中文** · [日本語](README.ja.md)

</div>

Rebut 是一个 MCP 服务器，可使用 OpenAI、Anthropic Claude 或 Gemini Developer API 审查指定代码和 diff。审查材料会发送给你选定的供应商。

0.3.0+ 的 Claude 支持按 `rebut set provider anthropic` → `rebut set api-key` → `rebut setup --client claude` 设置；宿主与供应商分别选择。

Rebut 0.7.0 起支持 Gemini。请参阅 [Gemini 密钥与配置档设置](docs/guide/zh-CN/configuration.md#gemini-developer-api)。

## 快速开始

需要 Node.js 24+。本例使用 macOS Keychain。

```sh
npm install -g rebut-mcp
rebut set api-key
rebut setup --client codex
rebut doctor --connect
```

注册后重启 Codex。Linux/env 与 Vaultwarden 设置见[安装指南](docs/guide/zh-CN/installation.md)。

新安装使用本地 stdio。跨设备共享预算与请求账本时选择 [Worker 模式](docs/guide/zh-CN/installation.md#可选-worker-部署)。已有 Worker 设置保持不变。

`review` 会发起付费审查。`doctor --connect` 只检查连接，无需调用模型。结果不确定时，请用原请求 ID 在同一后端查询状态，避免用新 ID 重试。

## 指南

- [安装](docs/guide/zh-CN/installation.md)
- [配置](docs/guide/zh-CN/configuration.md)
- [运维](docs/guide/zh-CN/operations.md)

[发行记录](https://github.com/abruption/rebut/releases) · [MIT](LICENSE)
