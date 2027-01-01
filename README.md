# PaperReader Local · 留白

一个适合在手机上审阅论文的本地阅读器。文稿放在电脑上，在手机上阅读、批注，也可以将意见交给 Antigravity 处理。

<p>
  <img src="docs/images/reading.png" alt="阅读界面" width="280">
  <img src="docs/images/annotation.png" alt="段落批注" width="280">
</p>

上图使用仓库内置的虚构示例。

- 导入 PDF、Markdown，支持双语文稿和 KaTeX 公式排版。
- 选中原文、段落或当前页进行批注，保留原文定位和历史版本。
- 已加载的文稿可以离线阅读；断网时保存批注，恢复连接后同步。
- 提供 Android 客户端源码，支持关联 Antigravity 会话。

## 快速开始

Linux，Python 3.10+。克隆仓库后运行：

```sh
git clone https://github.com/Passtar44/PaperReader-Local.git
cd PaperReader-Local
python3 tools/prepare_assets.py
python3 server.py --show-token
python3 server.py
```

打开 http://127.0.0.1:8787，输入 `--show-token` 显示的密钥。导入 PDF 时需要另装 Poppler（Ubuntu / Debian：`sudo apt install poppler-utils`）。

## 更多

- [Android 编译和连接、Antigravity 接入、数据备份](docs/setup.md)
- [MIT License](LICENSE) · [第三方依赖](THIRD_PARTY.md)

文稿和批注默认存于本地。AI 接入默认关闭；明确关联文稿后，AI 服务可能读取批注及原文，请勿关联涉密文稿。
