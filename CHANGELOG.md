# Changelog

## 0.1.11

- README 安装章节：补上 `magpie plugin add github:FireLv/magpie-model-radar` 的远端安装，原来的本机目录写法降为「本地开发安装」。
- 修「刷新到最新版」在 GitHub 远端安装下失效：`magpie plugin off/on` 改为按包名 `magpie-model-radar` 寻址；Magpie 只认包名或 `github:` spec，不认 `node_modules` 下的安装目录路径（本地路径安装两种都认）。

## 0.1.10

- 修「刷新到最新版」：`plugin off` 后轮询 `18791/_health`，等旧实例真正退出再 `plugin on`（最长 30s），不再因固定等 1.2s 撞上「18791 仍被占用（build model-radar@0.1.9）」把插件标 failed；页面等待窗口从 20s 放宽到 60s。
- `listenLocal` 的端口释放重试从 5s 放宽到 20s。

## 0.1.9

- 模型列表的表格数据单元格同步居中显示。

## 0.1.8

- 模型列表表格：表头居中，单元格加边界线，数据行隔行变色。

## 0.1.7

- 模型列表新增「操作」列：每行「立即探测」按钮，单模型即时探测，结果弹框展示并更新该行状态。
- 说明列默认只显示前 10 个字（超出加 `...`），鼠标悬浮显示完整说明。

## 0.1.6

- Codex 形状探测：`codexAsSent: true` 的供应商（如星驰API）走 `/v1/responses` + `stream:true` 的 Codex 请求头探测（取自 Magpie `client-shapes.json` 的 codex 块），不再把供应商的「官方客户端」门禁 403 误报为被拒。
- 页面右上角显示当前插件版本。

## 0.1.5

- 页面右上角新增「刷新到最新版」按钮：调用 `magpie plugin off/on` 重载插件宿主，自动轮询服务回来后刷新页面，不用再去插件列表先停用再启用。

## 0.1.4

- 分类新增 Gemini（Gemini Neon、Carbon 等）。
- 分类按钮后的数字随可用性筛选动态统计（默认「成功」时只统计成功模型）。

## 0.1.3

- page key 持久化到 `plugin-data/magpie-model-radar/page-key`，插件宿主重载不再让旧页面 401。
- 页面遇 401 自动带 `auth-reload=1` 重载一次。
- 时间统一为 `yyyy-MM-dd HH:mm:ss`，列名改为「更新时间」。
- 模型列改为三行显示：显示名 / `id ·` / `ctx ctx / out out`。

## 0.1.2

- 可用性筛选（默认「成功」）、分类筛选（OpenAI / Anthropic / 国模 / 其他）、按名称（默认倒序）与按供应商（默认正序）排序。
- 供应商列表默认只显示已启用供应商，新增「显示全部」复选框。

## 0.1.1

- 修复 sandbox iframe（`Origin: null`）下的 CORS 与 OPTIONS 预检。
- 修复停用→启用时的端口占用：5 秒内重试监听 18791。

## 0.1.0

- 初版：供应商选择、定时扫描、模型列表快照（新增/消失）、逐模型可用性探测。
