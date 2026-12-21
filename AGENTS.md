# 双幕发布规则

用户要求发布新版本时，GitHub 和 Gitee 的公开 Release 都要提供同一份 Chrome 扩展安装包。日常提交和 `git push` 不触发发版。

1. 核对 `package.json` 和 `public/manifest.json` 的版本号一致。运行 `bun run package`，通过检查和测试后保留本次生成的 `release/shuangmu-<版本号>.zip`。两站共用这一份文件，避免重复打包改变校验值。
2. 将发布提交及对应的 `v<版本号>` 标签推送到两个仓库，核对两边标签指向相同的发布提交。
3. 在 [GitHub](https://github.com/caojiafeng76/srt-extension/releases) 和 [Gitee](https://gitee.com/caojiafeng/srt-extension/releases) 分别发布该标签的 Release，上传安装包，等待附件处理完成。平台自动生成的源码压缩包不能替代安装包。
4. 运行 `bun run verify:release`，确认无需登录即可从两站下载安装包，且两份下载的 SHA-256 均与本地发布包一致。向用户提供两站下载链接。

若只有一站成功，保留已发布的版本和附件，补齐另一站后重新校验。遇到无法解决的阻碍时，说明哪一站尚未完成。不要把访问令牌或 API Key 写入仓库、安装包或发布说明。
