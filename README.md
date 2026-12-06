<p align="center">
  <img src="docs/assets/yunshu-bot-hero.webp" alt="云舒bot 的湖畔主题" width="880">
</p>

<h1 align="center">云舒bot</h1>

<p align="center">在 DeepSeek Harness 里商量、派单、验收，打开任务卡查看进度和交付文件。</p>

<p align="center">
  <a href="https://github.com/zhouxiansheng-good/yunshu-bot/releases/tag/r44.3"><strong>下载 Windows 版</strong></a>
  · <a href="#安装">安装步骤</a>
  · <a href="#从源码构建">从源码构建</a>
  · <a href="LICENSE">许可</a>
</p>

---

## 从一句话到交付

在 DeepSeek 的输入框里说「整理这份会议记录，列出谁负责什么、什么时候交」。把要交的东西和验收标准聊清楚，就可以派单。规划、执行和独立审核各有分工。审核需要补项时，整改单会带上原来的要求。完成后，在原聊天里打开交付文件。

<p align="center">
  <img src="docs/assets/yunshu-bot-workbench.webp" alt="云舒bot 工作台的工作概览，展示正在执行的工单和工具入口" width="880">
</p>

### 打开云舒能做什么

- **看任务。** 点输入框旁的「云舒」，先看等你确认或遇到卡点的任务。打开任务卡可以查进度、审核意见和交付文件。手头的任务中断时，点「接续」回到原工单。
- **定目标。** 在「Bot 工具 → 目标推进」写下要做的事和完成标准。可以查看当前步骤、暂停，或者继续原目标。
- **留住有用的记忆。** 在「记忆」里找到、修订已保存的事实和经验。也可以在「人格」里写下你希望云舒怎么跟你协作。
- **直接说，直接听。** 点麦克风口述，点耳机听回复。音乐按钮播放云舒配乐《湖畔夜曲》。
- **让桌宠报进度。** 接上 Coopanion 后，右键打开「云舒任务」，就能看到每张工单进行到哪一步。点一条提醒，回到原聊天里的那张任务。
- **安排协作成员。** 在「协作成员」里分别为规划、执行和审核选模型，也能给每个角色排上备用。可用本机的 Codex、Claude Code 配置，或添加自己的模型接口。
- **管理技能和插件。** 在主聊天里提安装、更新或回退的请求。已装插件和工作区技能可在「Bot 工具」里查看。
- **查看和维护运行状态。** 在「Bot 工具」里检查渠道连接、管理提醒，查看维护诊断、处理提案和历史执行记录。

## 安装

适用于 **Windows x64**，需要先安装并打开一次 DeepSeek Harness。

1. 退出 Harness，下载并解压 `Yunshu-R44.3-Windows-x64.zip`。 [下载页](https://github.com/zhouxiansheng-good/yunshu-bot/releases/tag/r44.3)
2. 双击解压目录里的 `Install-Yunshu.cmd`，确认程序和数据目录，输入 `YES`。
3. 重开 Harness，在输入框旁打开云舒总开关。点「云舒」打开工作台，或直接在聊天里说你要做什么。

安装包附带本地记忆向量模型和中文语音模型。协作成员按各自配置连接模型服务。桌宠联动需要安装 Coopanion 并接入云舒。

## 从源码构建

在 Windows 上装好 Python 3.11+ 和 Node.js 24+，在仓库根目录运行：

```powershell
python scripts/build.py
```

构建结果位于 `dist/Yunshu-R44.3-Windows-x64.zip`。脚本按锁定版本下载模型并核对 SHA-256。

| 目录 | 内容 |
| --- | --- |
| [packages/desktop](packages/desktop) | 桌面入口、记忆、语音、人格和媒体 |
| [packages/united](packages/united) | 工单派发、协作成员、任务台和交付 |
| [integrations](integrations) | Gemini 桌面适配源码 |
| [installer](installer) | Windows 安装和卸载脚本 |

## 许可

云舒bot 自有新增代码适用 PolyForm Noncommercial 1.0.0。个人及非商业用途可以查看、使用和修改，商业使用需另行取得授权。此前按 MIT 发布的代码仍可依据原许可使用，第三方组件沿用各自许可证。 [非商用许可证](LICENSE) · [既有 MIT 许可](LICENSE-MIT-LEGACY) · [第三方组件](THIRD_PARTY_NOTICES.md)
