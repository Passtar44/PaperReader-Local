# 使用说明

## 阅读和批注

在阅读器的「文件」菜单导入 UTF-8 Markdown 或 PDF。PDF 导入及原版页面预览需要 Poppler 的 `pdfinfo`、`pdftotext` 和 `pdftoppm`。阅读视图由 PDF 提取文字得到；复杂表格、数学公式和扫描页需要对照原版，不提供 OCR。双语切换要求文稿本身已有两种语言，并不会自动翻译。

已加载的文稿和批注草稿保存在浏览器本地；断开连接仍可记笔记，恢复后自动尝试同步。请勿在同步完成前清除站点数据或使用无痕窗口。首次打开、换设备或查看未缓存的原版页面需要连接服务。

## Android 客户端

仓库提供源码，不发布预签名 APK。当前配对工具针对 Linux 主机和 Android arm64。

1. 从 [Tailcat v0.8.0](https://github.com/tailscale/tailcat/releases/tag/v0.8.0) 获取 `android_arm64` 发行包（不是 Linux arm64）。电脑端安装对应平台的 Tailcat CLI，确保 `tailcat` 可从 PATH 调用。
2. 在仓库根目录准备资源：

   ```sh
   python3 tools/prepare_assets.py --android-tailcat /path/to/tailcat_0.8.0_android_arm64.tar.gz
   ```

   资源脚本会校验发行包摘要。网络受限时，也可用 `--katex-archive /path/to/katex-0.19.4.tgz` 指向已下载的官方 KaTeX 包。

3. 使用 Android Studio 打开 `android/`，安装 SDK 36、JDK 17 和兼容的 Gradle；或使用 SDK 36、build-tools 36.0.0、JDK 17 和 `zip` 直接构建：

   ```sh
   export ANDROID_HOME=/path/to/android-sdk
   sh tools/build_android.sh
   ```

   APK 位于 `android/build/PaperReader-unsigned.apk`。安装前需用你自己的密钥签名。

4. 在手机打开应用，复制屏幕显示的设备公钥（不要复制私钥）。确认电脑端运行了 `python3 server.py`，然后在电脑终端执行：

   ```sh
   python3 mobile/pair.py approve '手机显示的公钥'
   python3 mobile/pair.py run
   ```

   Linux 还需要 `ss` 命令。将 `~/.local/share/paperreader-public-pair/pair-address` 中的配对地址通过私密渠道传给手机，再登录阅读器。设备公钥、配对地址和阅读器访问密钥是不同的东西。

该隧道限制为单个授权设备和阅读器端口，无需开放公网端口。发布版已测试 Android 源码编译和 APK 构建；真实手机跨网连接仍需自行验证。

## Antigravity 接入

可选。必须自己安装支持官方 Sidecar 和 `agentapi` 的 Antigravity 环境。

1. 导入一份有权向 AI 服务提供的测试文稿，查看本地的文档编号：

   ```sh
   python3 -c "import server; print([(d['id'],d['title']) for d in server.library_catalog()[0]])"
   ```

2. 选择所需会话。用文档 ID 和会话 UUID 代替以下占位符：

   ```sh
   python3 auto_review.py link --document-id DOCUMENT_ID --conversation-id CONVERSATION_UUID
   ```

3. 在提供官方 `agentapi` 的 Sidecar 中运行：

   ```sh
   python3 auto_review.py run --confirm '仅审阅不改原稿'
   ```

只有绑定后保存的批注才入队。每三分钟检查一次，或积满三条立即发送；确认发送后重置计时器，不补发历史批注。停止该进程即停止发送，`python3 auto_review.py status` 可查看队列。

交接消息首先只含定位符，但助手随后可能读取原文及意见，并交给你选择的 AI 服务处理。请勿绑定涉密文稿，此项目不提供 AI 账号或模型。发布测试未调用真实 AI 服务。

## 数据和测试

服务默认绑定回环地址 `127.0.0.1`，不要直暴露公网。`data/` 保存文稿和批注，浏览器另有缓存，两者都不是加密保险箱。备份前先正常停止服务。不要分享访问密钥、数据库、配对状态或私人文稿，也不要将它们提交到 Git。

运行 `python3 -m unittest discover -s tests -v` 可执行独立测试，只使用合成文档和随机回环端口，不修改已有文库。

[返回项目主页](../README.md)
