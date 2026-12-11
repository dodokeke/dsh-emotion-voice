# dsh-emotion-voice

[![npm](https://img.shields.io/npm/v/dsh-emotion-voice)](https://www.npmjs.com/package/dsh-emotion-voice) · [更新记录](CHANGELOG.md) · [发布记录](https://github.com/dodokeke/dsh-emotion-voice/releases) · MIT

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的语音朗读插件：把助手的回复读出来，
按句子判断语气，**边合成边播放**——第一句合成完就出声，不用等整段。

支持任何 Breeze（ElevenLabs 兼容）账号下的复刻音色；没配 API Key 时自动退回免费的预设音色。

![朗读按钮与设置页](docs/preview.svg)

## 功能

| 功能 | 说明 |
|---|---|
| 朗读上一条回复 | 输入框右侧的「朗读」按钮 |
| 朗读长度可调 | 5 / 15 / 30 秒或全文，默认 30 秒 |
| 朗读任意文本 | 设置 → **语音音色** → 底部输入框 |
| 多音色 | 账号下的复刻音色全部可选，另带 5 个免 Key 预设 |
| 句子级语气 | 句号 / 感叹号 / 问号 + 语气词，决定语速与音高 |
| 流式播放 | 首句合成完就开始播，长回复不再干等 |
| 停顿与响度 | 装了 ffmpeg 时自动做变调、静音裁剪、响度归一 |

## 安装

需要 DeepSeek Harness 桌面版（0.2.2 及以上测试通过）。

**方式一：npm**

```bash
npm install dsh-emotion-voice
```

装好后把 `node_modules/dsh-emotion-voice` 这个目录通过 **添加插件** 加入 DSH。

**方式二：从仓库克隆**

```bash
git clone https://github.com/dodokeke/dsh-emotion-voice.git
```

打开 DSH → **插件** → **添加插件** → 选择刚克隆下来的 `dsh-emotion-voice` 文件夹。

装好后到 **设置 → 语音音色** 选音色，点「试听」即可。

## 配置 API Key

音色来自 Breeze（ElevenLabs 兼容接口），需要你自己的 Key：

```powershell
# 方式一：环境变量
setx BREEZE_API_KEY "你的key"
```

```powershell
# 方式二：写文件（推荐）
# 路径：%USERPROFILE%\.dsh-voice\breeze.key
New-Item -ItemType Directory -Force "$env:USERPROFILE\.dsh-voice"
Set-Content "$env:USERPROFILE\.dsh-voice\breeze.key" "你的key" -NoNewline
```

没有 Key 也能用：会自动列出 5 个百度预设音色（靠播放速率做出不同音色，音质一般）。

## 费用

语音合成按字符计费，由你自己的 Breeze 账号结算，本插件本身不收费。
朗读长度默认限制在 **30 秒音频**（约 130 字），超出部分在句子边界截断；
可在 设置 → 语音音色 里改成 5 秒 / 15 秒 / 全文。限制越短，额度越省、出音越快。

## 工作方式

```
文本 → 清洗 Markdown → 按句切分 → 逐句判断语气
     → 云端合成（流式，mp3）→ 一边到达一边转发给浏览器
     → <audio> 边下边播
```

- 同一句（同音色同语速）会缓存，重复朗读不重复计费
- 整段回复合成完成后也会整段缓存
- 云端同一时刻大约只允许 1 路并发，所以「下一句提前请求」而不是整体并行

## 常见问题

**点了朗读没声音？**

先看设置页底部的版本号旁边有没有提示。常见三种情况：

1. **额度用完**：界面会提示「语音额度不足」，去 Breeze 后台充值或领取每日免费额度
2. **没配 Key**：会退回离线预设音色，音质一般但能用
3. **流式中途断掉**：会提示「朗读中途中断」，多半是网络或额度问题

**为什么只读了一小段？**

默认限制在 30 秒音频（约 130 字），可在 设置 → 语音音色 里改成 5 秒 / 15 秒 / 全文。

**重复听同一条还会扣额度吗？**

不会。合成过的音频会缓存到 `~/.dsh-voice/cache/`，重启后依然有效。

## 已知限制

- 依赖 ffmpeg 做语气润色；**没装 ffmpeg 时跳过润色，朗读仍然可用**
- 只支持桌面版（Windows / macOS / Linux），不支持纯 Web 部署
- 音色目录来自你自己的账号，别人的音色 ID 对你无效
- 界面文案跟随 DSH 的界面语言（中文 / 英文），其它语言回退英文

## 更新记录

每个版本具体改了什么，见 [CHANGELOG.md](CHANGELOG.md)；只想看版本列表可以点
[Releases](https://github.com/dodokeke/dsh-emotion-voice/releases)。
## 目录结构

```
index.js          Host 半边：路由、合成、缓存、流式转发
prosody.js        句子切分、语气判断、ffmpeg 润色
client.js         Web 半边：设置页、朗读按钮、播放器
cordis.patch.yml  插件挂载声明
locale/           中英文案
icon.svg          图标
```

## License

MIT
