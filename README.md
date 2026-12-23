# Paseo Roundtable · 群聊室

在 [Paseo](https://paseo.sh/) 工作区里邀请多个 Agent 加入同一个房间。每位成员有自己的会话，可以独立回答，也可以读完其他成员的新发言再接着聊。

## 安装

需要 Paseo 0.21.1 或更高版本，服务端运行环境须提供 `node:sqlite`。在目标主机的 **Settings → Plugins** 开启插件。Paseo 插件可以访问主机文件和进程，请先确认你信任要安装的代码。

在运行 Paseo 后台服务的环境中执行以下命令。如果服务运行在 WSL 中，就在对应的 WSL 发行版里执行。

```sh
paseo plugin install git:Wendyl42/paseo-roundtable
paseo plugin ls paseo-roundtable
```

状态显示 `running` 后，点击工作区顶部的「群聊」，或在命令中心搜索「新建 / 打开群聊室」。选择成员，发出第一条消息。可以在 **Settings → Host → Agent profiles** 配置成员。没有自定义配置时，插件会列出可用提供方的默认模型。

后续更新运行 `paseo plugin update paseo-roundtable`。

## 使用

- 点击输入框上方的成员名暂停或恢复回复。恢复后，该成员会在下次回复前补读错过的消息。
- 点击「再聊一轮」让成员接着讨论。打开单条回复的上下文，可以查看本次发送给该成员的消息。
- 通过房间菜单复制或导出 Markdown 聊天记录。

## 数据与权限

成员沿用各自 Agent Profile 的权限。成员回复时，相关聊天内容会发送给对应的模型提供方。

聊天记录、成员配置和会话关联保存在运行服务的主机上，默认目录为 `~/.paseo/plugin-data/paseo-roundtable/`。两台独立的主机通过 Git 安装或更新插件时，各自保留自己的群聊数据。备份与恢复方法见 [OVERVIEW.md](./OVERVIEW.md)。

## 本地开发

在 Node.js 24 下运行类型检查和自动化测试。测试使用临时目录和模拟的 Agent。

```sh
npm ci
npm run typecheck
npm test
```
