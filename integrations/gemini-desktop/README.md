# Gemini 桌面端渠道

在已登录本机 Gemini 的 Windows 交互式桌面上，云舒可以使用三个工具：

| 任务台模块 | 工具 | 成功回执 |
| --- | --- | --- |
| 协作成员 | `yunshu_ext_gemini_text` | 本轮 Gemini 回复文本 |
| 图像生成 | `yunshu_ext_gemini_image` | 工作区中可读取的图片 |
| 视频生成 | `yunshu_ext_gemini_video` | 工作区中可读取的 MP4 |

每次新请求填写一个 `jobKey` 和 `prompt`。生图和视频还需提供工作区相对路径 `outputPath`。用 `referencePaths` 选择本次要发送给 Gemini 的参考图。生成过程中请给桌面窗口留出操作时间。收到超时或等待回执时，在原 DeepSeek 会话内对同一工具传 `action: "status"` 和原来的 `jobKey`。确认要重新生成时才另起新标识。

宿主负责云舒总开关、各渠道开关、会话授权和文件摘要。运行桥需要 Python 3、pywinauto、pywin32、psutil、Pillow 以及用于验证视频的 OpenCV（cv2）。默认查找当前 Windows 用户安装的 Python，也可在本插件的 Cordis 配置中指定 `pythonPath` 为解释器完整路径。安装打包后的 tgz 时使用 Harness 的 `plugin --profile desktop add`。启动时需要已安装提供 `yunshuControl` 的云舒桌面插件。
