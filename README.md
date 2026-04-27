# Codex-query

Codex-query 是一个用来登录账号并在 VSCode 里查看模型额度。


## 安装 VSIX

从 GitHub Release 下载：

```text
codex-query-0.0.1.vsix
```

然后安装：

1. 打开 VSCode，点击左下角设置齿轮（Settings）。
2. 进入 `Extensions`（或按 `Ctrl + Shift + X` 打开扩展面板）。
3. 在扩展面板右上角点击 `...`。
4. 选择 `Install from VSIX...`。
5. 选择下载的 `codex-query-0.0.1.vsix`。
6. Reload VSCode。



成功后左侧会有一个插件， 打开，登录时插件会自动开一个本地回调地址，例如：

```text
http://localhost:51121/oauth-callback
```

然后自动打开浏览器 OAuth 页面：

- 浏览器里已经登录账号：通常只需要选择账号/确认授权，回调会自动返回 VSCode 插件。
- 浏览器里没登录账号：Google 会先要求登录，再确认授权。

授权成功后，插件会自动拿到回调里的 `code`，换取 `access_token` 和 `refresh_token`，不用手动复制回调地址。

## 二开



```powershell
git clone https://github.com/gao-jian-bin/Codex-query
cd Codex-query
```


## 打包

在项目目录运行：

```powershell
npm run package
```

生成：

```text
codex-query-0.0.1.vsix
```
