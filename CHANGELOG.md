# Changelog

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
