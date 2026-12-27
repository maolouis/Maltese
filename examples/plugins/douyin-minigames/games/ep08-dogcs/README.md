# 小狗CS

Three.js 竖屏互动内容。Feed 点主光球会点亮。默认通过自绘详情入口（或 `--detail-entry host` 时的宿主主按钮）打开详情，把三个光球拖进同色圆环。返回重进会保留已归位的光球，通关后可再来一局。

在生成目录执行：

```sh
douyin-interact-bridge-cli check .
douyin-interact-bridge-cli preview .
douyin-interact-bridge-cli preview . --scene detail
douyin-interact-bridge-cli pack . --out ../light-orb-dy.zip
```

两页共用 `main.js` 创建的渲染器、画布和互动内容进度。`scenes/feed.js` 处理 Feed 点按。`openplay.json` 的 `detailEntry` 让 CLI 将 `scenes/detail.js` 和 `detail/assets/level.json` 放进 `detail` 分包。构建目录是 `.douyin-interact-bridge-cli/build/`。

Feed 首屏上报后预加载 `detail` 分包，切到详情时读取关卡并挂载玩法。详情冷启动直接加载。

Three.js 固定用 r160（three@0.160.1），文件在 `vendor/three/` 里，不需要 `npm` 安装，也不引用外链。只用 skill 的 `references/threejs/threejs-r160.md` 白名单里的 API。
