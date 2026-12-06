<p align="center">
  <img src="docs/assets/yunshu-bot-hero.webp" alt="云舒bot 的湖畔主题" width="880">
</p>

<h1 align="center">云舒bot</h1>

<p align="center">在 DeepSeek Harness 里商量、派单、验收，打开任务卡查看进度和交付文件。</p>

<p align="center">
  <a href="https://github.com/zhouxiansheng-good/yunshu-bot/releases/tag/r44.3"><strong>下载 Windows 版</strong></a>
  · <a href="#功能">看功能</a>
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

工作台显示会议纪要工单的进度。以下截图使用演示数据。

## 功能

### 任务台与目标推进

- **工作概览**　点输入框旁的「云舒」，先看当前工单和等你处理的事项。
- **任务台**　打开工单看规划、执行、审核和交付记录，可以预览文本和试听旁白。任务中断后，从原工单接着做。
- **目标推进**　在主聊天说清目标和怎样算做完。开始后可以查进度、暂停或继续，也可以指定开始时间。

<details>
<summary>查看工单详情</summary>


**工单详情**

<p align="center">
  <img src="docs/assets/yunshu-bot-task-detail.webp" alt="工单详情列出四个处理阶段，以及发回的三个文件" width="880">
</p>

</details>

### 记忆、人格与媒体

- **记忆**　搜索当前项目记过的事实、决定和笔记，打开记录可以补写、更正或看历史版本。
- **人格**　在「个人规则」写下协作习惯和做事标准，在「情感」调整回应方式。
- **媒体**　在当前工作区查找聊天中留下的附件，打开来源，也可以导入本地文件。
- **空闲教练与存档**　在「更多 → 自动化与存档」选择教练的整理方式，查看或切换记忆、身份与媒体的存档位置。

<details>
<summary>查看记忆、人格和媒体界面</summary>


**记忆**

<p align="center">
  <img src="docs/assets/yunshu-bot-memory.webp" alt="项目记忆页，包含检索框、记录列表和事实详情" width="880">
</p>

**人格**

<p align="center">
  <img src="docs/assets/yunshu-bot-persona.webp" alt="人格设置页，包含协作规则及情感设置" width="880">
</p>

**媒体**

<p align="center">
  <img src="docs/assets/yunshu-bot-media.webp" alt="媒体库，显示可筛选的工作区文件" width="880">
</p>

</details>

### 语音、音乐与桌宠

- **语音**　点麦克风口述，点耳机听回复。打开「语音」可选识别和朗读方式，也能试听。
- **音乐**　点音符播放云舒配乐《湖畔夜曲》。
- **提醒与桌宠**　在主聊天查看提醒、设置免打扰。装好 Coopanion 并接入云舒后，右键打开「云舒任务」，点任务就能回到原聊天。

<details>
<summary>查看语音界面</summary>


**语音**

<p align="center">
  <img src="docs/assets/yunshu-bot-voice.webp" alt="语音设置页，包含中文识别和朗读选项" width="880">
</p>

</details>

### 协作成员与创作渠道

- **协作成员**　在「工具与设置 → 能力配置 → 成员与渠道」安排规划、执行、审核的主用和备用成员，可接入本机的 Codex、Claude Code 或配置自己的模型接口。
- **图像生成**　在「成员与渠道」接入图像服务并选模型，让云舒把生成的图交到工作区。
- **视频制作**　将画面与音轨合成为视频。另装 Gemini 桌面适配器并登录 Gemini 后，可在工单中进行文字咨询、生成图片或生成视频。 [Gemini 桌面适配](integrations/gemini-desktop/README.md)
- **QQ 和微信**　接入对应的消息桥后，在主聊天预览并确认消息，发出后查看发送结果。

### 技能与插件

- **工作区技能**　在「能力配置 → 技能与插件」查看已加载技能及来源。在主聊天可提出安装或回退技能的请求。
- **已装插件**　在同一页看插件详情并启停。在主聊天可请求安装、升级或卸载。

### 功能开关与运行维护

- **功能开关**　从右上角「更多」打开，按需开启任务台、记忆、语音等功能。
- **运行诊断**　从「更多 → 运行诊断」刷新本机组件状态，看每项检查结果。
- **网络连接自检**　在「工具与设置 → 系统自检与自愈 → 修复日志」打开「网络诊断」，检查渠道连接和代理。
- **系统维护**　在「故障与修复记录」查看故障和修复提案，处理提案，查阅执行与回退记录。

<details>
<summary>查看 Bot 工具面板</summary>


**Bot 工具**

<p align="center">
  <img src="docs/assets/yunshu-bot-bot-tools.webp" alt="Bot 工具面板，展示目标推进、提醒、网络、维护、技能和插件入口" width="880">
</p>

</details>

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

云舒bot 自有新增代码适用 PolyForm Noncommercial 1.0.0。个人及非商业用途可以查看、使用、修改和分享。商业使用需另行取得授权。此前按 MIT 发布的代码仍可依据原许可使用，第三方组件沿用各自许可证。 [非商用许可证](LICENSE) · [既有 MIT 许可](LICENSE-MIT-LEGACY) · [第三方组件](THIRD_PARTY_NOTICES.md)
