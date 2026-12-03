# VPS / NAS 同步服务端

这是已编译 Node.js 包，版本与来源提交见 `version.json`，协议版本为 3，使用客户端规划同步。无需 TypeScript 源码或编译工具。

推荐使用 Docker Compose：复制 `.env.example` 为 `.env`，设置随机 32 字节十六进制的 `SETUP_SECRET`，执行 `docker compose up -d --build`。该命令直接消费 `dist`，只在目标容器内安装生产依赖及原生 SQLite 模块。默认监听 `127.0.0.1:8787`，通过自己的反向代理提供 HTTPS。文稿与素材持久化在 `sync-data` 卷中。

也可在 Node.js 24 环境中执行 `npm ci --omit=dev`，设置 `SETUP_SECRET`、`DATA_DIR`，然后 `npm start`。`better-sqlite3` 是原生模块，需要目标系统可用的预编译包或 C++、make、Python 编译环境；不要复制其他系统上的 node_modules。

升级前备份原持久化目录，先为所有需要继续同步写入的设备安装配套新版客户端。新版客户端可连接旧服务，新服务拒绝旧客户端的新写入，并保留只读拉取和已有回执查询。

在维护窗口停止旧服务及图片回收，换用新版包并沿用原 Compose 项目名（或指定相同 `-p` 参数）、卷名、环境变量及 DATA_DIR，再执行 `docker compose up -d --build`。新服务启动时自动按顺序应用全部尚未执行的迁移，包括 `0015_client_planned_sync.sql`，原设备身份与素材保留。不要在旧服务仍处理请求时单独应用迁移，不要使用 `docker compose down -v`，也不要直接回滚到不支持新迁移的旧服务。桌面更新不会自动更新此服务。

运行组件版本与许可正文见 `third-party.json`。此包不包含用户数据库、素材或真实凭据。
