# NeuCore

NeuCore 是以真源限制消息权限的 Node.js ESM 类库骨架。项目只使用 Node.js 内置模块。

- `npm run check` 验证真源、总线、插座、迁移和 HTTP CRUD。
- `npm start` 装配示例插头并打印考勤牌。
- `npm start -- --serve` 在本机 3000 端口运行示例。GET、POST、PATCH、DELETE 使用 `/tasks`，事件流使用 `/events`。POST 接收实体字段，PATCH 接收 `{ id, changes }`，DELETE 接收 `{ id }`。
- 从 `index.mjs` 导入 `Core`、`Runtime`、存储和启动入口。源码按规格的前八层放在 `src/`，启动和检查入口放在根目录。

## 示例约定

- `kind.json` 以 `kinds` 定义实体，按 `subsystems[].modules[]` 定义权限。模块的 `entities` 声明实体所有权。`crud: true` 为所拥有实体启用七个通用消息的处理或发布权限。`crudSends` 按实体和操作声明出站权限。普通消息仍直接声明在 `handles`、`publishes`、`subscribes`、`sends`，出站查询也使用 `sends`。
- `mounts.json` 按数组顺序装配，每个条目指定 `slot`（子系统和模块以冒号分隔）、`plug`、`file` 和可选 `deps`。装配失败记入考勤牌，已登记的订阅会撤销，其余条目继续装配。
- `business.json` 按实体配置 `unique`、`states`、`exclusive`、`parent`、`lifecycle` 和 `references`。关联策略为 `clear`、`cascade` 和 `restrict`，级联涉及的记录编号随主删除事件发送。
- 默认仓库为内存。服务模式的事件归档在 `.neucore/archive/`，按 UTC 日期分文件。自定义启动可传入 `FileStore` 和 `Archive`。FileStore 在单进程内通过切换记录目录提交，旧目录和迁移备份保留在磁盘上。
- 改版由宿主显式调用 `Runtime.Crud.migrate({ repository, types, business, steps })`。迁移计划按顺序使用 `rename`、`add`、`remove`、`replace`，并用目标版本的类型检查结果。整个批次验证成功后提交。
- 查询上下文禁止经同一总线发出请求、事件或登记处理者，内置查询仅使用仓库读取。装配使用受信任的本地 ESM 插头，权限边界作用于框架提供的能力。
