# 留白 · PaperReader Local

在手机上读自己的文稿，选中一句话、一段文字或当前页，直接留下批注。阅读器记住原文位置，不会因为切到另一段就把意见挂错地方。无需注册；不开启可选审阅功能，也能完整使用本地阅读和笔记。

## 先跑起来

Linux、Python 3.10+；不需要 Python 第三方包。克隆后在仓库根目录运行：

```sh
python3 tools/prepare_assets.py      # 一次下载固定版本的 KaTeX，校验后保存在本地
python3 server.py --show-token      # 为这个新实例创建并显示独立访问密钥，勿分享或提交
python3 server.py
```

打开 **http://127.0.0.1:8787**，输入上一步的密钥。内置的是虚构的《纸桥小记》：选中一句，点「批注选中内容」并保存，再到「笔记」查看。数据目录在首次启动时创建，不需要事先配置账号、数据库或 AI。

- **带入自己的文稿：**「文件 → 导入自己的 PDF / Markdown」。Markdown 为 UTF-8；PDF 需要系统安装 Poppler 的 `pdfinfo`、`pdftotext` 和 `pdftoppm`（Debian/Ubuntu 软件包 `poppler-utils`）。PDF 阅读流为提取文本，复杂版式、表格、公式可对照原版页面；不做 OCR。
- **双语和公式：** 双语文档可在设置切换语言；同一段落用稳定 ID 对齐。公式在本机排版。没有自动翻译；不依赖第三方字体 CDN。导入单篇 PDF/Markdown 不会凭空生成另一语言。
- **断开连接：** 已加载的文档可继续阅读和记笔记，已保存的待上传批注在当前浏览器本地排队。请勿清除站点存储或使用无痕模式，直到确认已同步。新设备、首次打开或未缓存的原版页需要连接。
- **原始文稿与笔记：** 服务器保存在 `data/`（默认不会被 Git 跟踪）；浏览器另存阅读缓存。备份请先正常停止服务器，私下备份整个 `data/` 目录。缓存和数据库不是加密保险箱。只在可信设备使用。
- **运行测试：** `python3 -m unittest discover -s tests -v`。测试使用临时目录、随机回环端口和合成数据，不修改你的文库。

## 可选：Android 客户端

不使用 Android 专用客户端也能先在电脑浏览器体验。仓库提供 Android WebView 客户端源码和 Linux 端的单设备配对工具；不包含签名密钥、APK、预编译隧道或任何已有配对关系。

1. 从 [Tailcat v0.8.0 官方发行页](https://github.com/tailscale/tailcat/releases/tag/v0.8.0) 获取 **Android arm64** 压缩包（不是 Linux arm64）。电脑端另装对应平台的 Tailcat，并确保 `tailcat` 在 PATH 中。
2. 在根目录运行 `python3 tools/prepare_assets.py --android-tailcat /path/to/tailcat_0.8.0_android_arm64.tar.gz`。程序核对固定版本的文件摘要，准备本机编译所需的资源。如果已离线下载 KaTeX，可加 `--katex-archive /path/to/katex-0.19.4.tgz`。
3. 在 Android Studio 打开 `android/`，使用 SDK 36、JDK 17 及兼容 Gradle 编译并用你自己的密钥签名。另有轻量路径：安装 Android build-tools 36.0.0、JDK 17、`zip`，设置 `ANDROID_HOME`，执行 `sh tools/build_android.sh`；输出为 **未签名** 的 `android/build/PaperReader-unsigned.apk`，安装前须自行签名。
4. 在手机首次启动后，取**手机公钥**（绝不是私钥），在服务端运行 `python3 mobile/pair.py approve '手机显示的公钥'`。启动本地阅读器后，运行 `python3 mobile/pair.py run`（Linux 需要 `ss`）。通过你自己的私密渠道将 `~/.local/share/paperreader-public-pair/pair-address` 中的配对地址传给这台手机。阅读器的访问密钥与隧道公钥分开。
5. 该路径仅允许已配对的设备连接到本机阅读器端口，不需要全局 VPN 或开放公网端口。没有在真实手机上验证时，不应把模拟浏览器测试等同于跨网连接验证。

## 可选：批注交给审阅助手

默认没有绑定会话，也没有后台自动发送。只需要本地笔记的使用者无需配置本节。安装了兼容 Antigravity 环境的用户可以明确选择一篇文档和一个会话；阅读器不提供模型或账号，不捆绑任何专有程序。

1. 先导入一份你**有权提供给所选模型**的测试文稿。启动服务后，执行 `python3 -c "import server; print([(d['id'],d['title']) for d in server.library_catalog()[0]])"` 在自己的终端查看文档编号。
2. 明确选择目标会话，再在同一实例根目录执行 `python3 auto_review.py link --document-id DOCUMENT_ID --conversation-id CONVERSATION_UUID`。只有此后为已绑定文档保存的批注才入队，不补发历史笔记。
3. 在有授权、提供 `agentapi` 的官方 Sidecar 环境中运行 `python3 auto_review.py run --confirm '仅审阅不改原稿'`。每三分钟检查一次或积至三条时发送，确认发送后重置定时器。停止此进程可以关闭发送。可用 `python3 auto_review.py status` 检查队列。
4. 交接消息首先只含定位符；**处理批注时，审阅助手会读取选区、意见和必要上下文，可能把它们交由所选服务处理。** 涉密稿件不要绑定。不要上传会话记录、数据库、密钥或运行目录。代码测试不消耗任何模型额度。

Web 服务仅绑定本机回环地址。项目不是加固的多人服务，不要把它裸露在公网。代码与第三方组件的许可范围见 [LICENSE](LICENSE) 和 [THIRD_PARTY.md](THIRD_PARTY.md)。
