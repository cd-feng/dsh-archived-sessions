# Changelog

## 0.2.2

适配 DeepSeek Harness 0.3.0-rc.4。

- WebServer 路由显式声明 `auth: 'required'`；移除对已删除的
  `connection.requestRejection` 的调用。
- 移除 `/archived-sessions/*` 旧裸路径及客户端的 404 回退；所有 purge 请求统一要求
  确认头和 JSON content-type。
- 版本要求移到顶层 `engines.dsh: ^0.3.0-rc.4`，移除无效的 `dsh.engines.dsh` 声明。
- 冒烟测试增加路由认证、旧路径移除和新路由契约断言；新增 `test/integration-0.3.mjs`，
  用真实 DSH 0.3 的 JSONL 后端在临时目录完成 list → dry-run → purge。
