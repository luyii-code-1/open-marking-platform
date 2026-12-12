# 阅卷系统教师使用手册

从[使用说明首页](docs/index.md)开始，按教师工作顺序阅读登录、制卡、审核、阅卷和成绩讲评。

文档配有演示题卡截图与流程示意图，图片中的身份信息经过处理。实际使用时，打开学校提供的阅卷网址。

## 本地构建

```sh
npm ci
npm run diagrams
npm run build
npm run check
```

使用 `npm run dev` 编辑文档，构建结果位于 `dist/`。使用 `npm run wiki:export` 生成原生 GitHub Wiki 内容，结果位于 `wiki-dist/`。内容目录和图片清单见 `docs/` 与 `scripts/screenshots.json`。
