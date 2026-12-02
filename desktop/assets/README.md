# AI Assistant 启动图标

由内置 `image_gen` 工具生成，2026-10-28。主视觉为蓝色圆角方块与白色客服聊天气泡，沿用现有桌面界面的蓝色。

| 文件 | 用途 |
|---|---|
| `app-icon-source.png` | 1254 × 1254 原始生成图，保留透明通道 |
| `app-icon.png` | 1024 × 1024；窗口、控制台、托盘和 macOS Dock |
| `app-icon.ico` | Windows 程序、快捷方式、安装器、卸载器；16 / 24 / 32 / 48 / 64 / 128 / 256 像素 |
| `app-icon.icns` | macOS 图标格式，最高 1024 × 1024 |

原图保留；交付格式仅做尺寸缩放和容器转换，保留透明通道。转换使用 macOS `sips`、`iconutil`，ICO 将各尺寸 PNG 帧按标准 ICO 目录封装。安装包只包含三个交付图标，不包含原图和本文。

## 完整生成提示词

```text
Use case: logo-brand. Asset type: production desktop application launcher icon for an existing blue-themed local AI customer support application, named AI Assistant. Create ONE finished square icon, front-on and perfectly centered, ideally 1024 by 1024. A softly rounded square in rich cobalt blue (#315ED5) with subtle deep-blue depth, bearing a bold white chat bubble cleverly shaped into a friendly minimal assistant face: two simple blue eyes, a small chat tail. The silhouette must read clearly at 16, 24, 32 and 64 pixels. Refined professional desktop software design, restrained soft highlights, mostly flat graphic surfaces, excellent contrast and balanced optical weight. The rounded-square tile occupies about 88-90 percent of the canvas with a small even margin. The canvas outside the rounded-square tile must be truly transparent. The white symbol is large, simple, consistent in weight, with ample breathing room inside the tile. No letters, no text, no wordmark, no phone handset, no WhatsApp logo, no extra sparkle symbols, no extra objects, no presentation board, no mockup, no background scenery. Deliver only the finished isolated app icon on transparent background.
```

调用参数：`transparent_background: true`。使用内置图片生成工具，没有使用 API CLI 回退。
