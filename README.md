# NeuCore

NeuCore 是以真源限制消息权限的 Node.js ESM 类库骨架。项目只使用 Node.js 内置模块。

- `npm run check` 只检查项目根目录的三份真源，按编号列出发现的错误。
- `npm test` 使用 `test/fixtures/` 的独立真源跑框架自测，包括总线、装配、迁移和 HTTP CRUD。
- `npm start` 装配示例插头并打印考勤牌。
- `npm start -- --serve` 在本机 3000 端口运行示例。GET、POST、PATCH、DELETE 使用 `/tasks`，事件流使用 `/events`。POST 接收实体字段，PATCH 接收 `{ id, changes }`，DELETE 接收 `{ id }`。
- 从 `index.mjs` 导入 `Core`、`Runtime`、存储和启动入口。源码按规格的前八层放在 `src/`，启动和检查入口放在根目录。

## 示例约定

- `kind.json` 以 `kinds` 定义实体，按 `subsystems[].modules[]` 定义权限。模块的 `entities` 声明实体所有权。`crud: true` 为所拥有实体启用七个通用消息的处理或发布权限。`crudSends` 按实体和操作声明出站权限。普通消息仍直接声明在 `handles`、`publishes`、`subscribes`、`sends`，出站查询也使用 `sends`。
- `mounts.json` 按数组顺序装配，每个条目指定 `slot`（子系统 ID）、`module`（模块 ID）、`plug`、`file` 和可选 `deps`。子系统的 `layer` 必须至少为 3 才可装配。省略时按第 3 层处理，旧版 `子系统:模块` 写法仍可读取。考勤牌分列插槽和模块，信封发送者仍保留模块标识。装配失败记入考勤牌，已登记的订阅会撤销，其余条目继续装配。
- `business.json` 按实体配置 `unique`、`states`、`exclusive`、`parent`、`lifecycle` 和 `references`。关联策略为 `clear`、`cascade` 和 `restrict`，未配置删除策略的引用默认阻止删除。所有 `ref` 均须指向现有记录。可加 `"to": "task"` 限定目标的实体种类，须精确匹配。`parent` 链禁止成环。删除提交后，主记录和级联删除记录各发 `deleted`，被清空引用的记录各发 `updated`。跨模块关联须在执行删除的模块中声明对应事件的 `publishes` 权限，运行时会在提交前核对。
- `unique` 可混写单栏和组合，例如 `"unique": ["name", ["tenantId", "folderId"]]`。组合至少有两个不同的栏位。任何一栏未填、为 `null` 或为空字符串时，该记录跳过这组查重。新增或更新撞上已有组合时返回 `409 CONFLICT`。
- 默认仓库为内存。服务模式的事件归档在 `.neucore/archive/`，按 UTC 日期分文件。自定义启动可传入 `FileStore` 和 `Archive`。FileStore 在单进程内通过切换记录目录提交，同一目录只支持一个写入进程。未变记录复用文件内容，提交后清理旧记录目录，迁移备份继续保留。可调用 `FileStore.prune()` 清理历史目录或重试清理。
- 改版由宿主显式调用 `Runtime.Crud.migrate({ repository, types, business, steps })`。迁移计划按顺序使用 `rename`、`add`、`remove`、`replace`，并用目标版本的类型检查结果。整个批次验证成功后提交。
- 查询上下文禁止经同一总线发出请求、事件或登记处理者，内置查询仅使用仓库读取。装配使用受信任的本地 ESM 插头，权限边界作用于框架提供的能力。

- 消息名至少三段，类型由最后一段判定。事件末段允许常规过去式及内置的不规则过去式和过去分词。`need`、`feed` 等常见原形会被排除。项目可在 `kind.json` 的 `eventVerbs` 中追加小写词，例如 `"eventVerbs": ["orbital"]` 允许 `work.clock.orbital`，仅对该次装配的运行实例生效。
- HTTP 网关默认限制正文为 64 KiB，可通过网页插件的 `deps.maxBodyBytes` 调整。无效输入、权限拒绝、记录缺失、冲突（含重名和关联删除冲突）、正文超限、无处理者和内部错误分别返回 400、403、404、409、413、503、500。

## 值类型、卸载与时钟

- **值类型（零件）**在 `kind.json` 的 `values` 中按名称声明字段，实体字段以 `{ "type": "value", "kind": "estimate" }` 引用。零件随实体存储，没有独立编号或时间。校验会递归检查必填项、字段类型和未知字段。零件可嵌套其他零件，禁止循环定义和直接嵌入实体引用，列表项可声明引用。默认值设在包含零件的实体字段上，更新时提供整个零件。库调用使用 `defineKinds(kinds, registry, values)`。
- **卸载插头**使用 `await runtime.socket.unmount(slot, module)`，例如 `unmount('work', 'clock')`。插座撤销订阅和受限总线权限，随后调用可选的清理函数。插头可从 `start(ctx)` 返回该函数。已进入处理函数的工作由插头自行结束。考勤牌通过 `runtime.attendance` 读取当前状态。
- **重新插上**使用 `await runtime.socket.remount(slot, module)`。只接受 `stopped` 或 `failed`，对 `running`、`starting`、`stopping` 直接报错。它复用初次装配的模型和清单条目，重新加载插头入口文件、解析依赖并执行 `start(ctx)`。入口文件的静态依赖仍受 Node.js ESM 缓存管理。考勤牌保留拒绝记录，并在 `attempts` 累计装配次数。旧总线持续拒绝动作。网页插头脱离时，其路由返回 503，重新插上后恢复。初次装配失败也可恢复，已断开的事件流客户端需重新连接。
- **时钟**使用 `base:clock` 插头。模块在 `publishes` 声明事件，每条 `deps.schedules` 计划指定 `name`、可选 `payload`，以及绝对时间 `at` 或相对延时 `afterMs`。可用正整数 `everyMs` 设置重复间隔，正整数 `times` 限制本次装配最多发几次。没有 `everyMs` 时最多发一次。重复发送按计划时间推进，错过的周期合并为一次，每次使用新信封。卸载取消计划，重插后相对延时和次数从头算。已过期的绝对单次计划跳过，已过期的绝对重复计划从下一个整周期开始。

- 布尔字段使用 `{ "type": "boolean" }`，接受 JSON 的 `true` 和 `false`，可用 `"default": false` 设置默认值。

## 多个网页入口

在 `kind.json` 中为各子系统声明自己的 `kind:web` 模块和收发权限，在 `mounts.json` 分别装配。例如，文档和项目模块可分别使用以下清单条目。示例中的消息仍须由各自模块的 `sends` 声明。

```json
[
  {
    "slot": "doc", "module": "web", "plug": "kind:web", "file": "./src/peripheral/index.mjs",
    "deps": { "maxBodyBytes": 8192, "routes": [{ "method": "GET", "path": "/docs", "name": "doc.document.query" }] }
  },
  {
    "slot": "project", "module": "web", "plug": "kind:web", "file": "./src/peripheral/index.mjs",
    "deps": { "routes": [{ "method": "GET", "path": "/projects", "name": "project.project.query" }] }
  }
]
```

所有入口共用一个 HTTP 服务。方法和路径的组合必须唯一，冲突时 `npm run check` 会列出两个模块。每条路由使用所属模块的署名、权限和正文上限。卸载某个模块时，它的路由返回 503，重插后恢复。全局 `GET /events` 由服务统一处理，只要还有一个网页入口在运行，已有事件流就会继续接收事件。

## 错误详情与考勤查询

业务错误沿用原来的 `code` 和英文消息。调用 `bus.request` 或 `bus.query` 时读 `error.details`。通过 HTTP 调用时读响应的 `details`，可按 `rule` 本地化提示。HTTP 500 仍只返回通用的 `code` 和 `error`。

| `details.rule` | 额外字段 |
| --- | --- |
| `unique` | `entity`、`fields`、`conflictWith`（已有记录编号） |
| `restrict` | `entity`、`id`、`blockedBy`（按引用实体和栏位分组，每组含 `entity`、`field`、`ids`） |
| `lifecycle` | `entity`、`field`、`from`、`to`、`allowed`（新建时 `from` 为 `null`，允许值为初始状态） |
| `required` | `entity`、`field`，由状态规则触发时另有 `state` |
| `readOnly` | `entity`、`field`、`state`（触发只读的状态） |
| `exclusive` | `entity`、`fields` |
| `reference` | `entity`、`field`、`target`、`to`（未限制目标类别时为 `null`） |
| `parentCycle` | `entity`、`field`、`id`（再次遇到的记录编号） |
| `invalidValue` | `entity`、`field`、`expected`，枚举字段另有 `values`，违反边界或格式时另有对应的约束键和适用的 `actual` |
| `compare` | `entity`、`fields`、`operator`、`values` |
| `appendOnly` | `entity`、`field`、`index` |
| `unknownField` | `entity`、`field` |
| `notFound` | `entity`、`id` |
| `forbidden` | `action`、`name`、`sender` |

嵌套零件使用 `estimate.amount` 这样的栏位路径。整个请求对象值不合法时，`field` 可为 `null`。

考勤使用只读消息 `runtime.socket.query`。在调用模块的 `sends` 中声明该消息，再通过受限总线查询。网页模块可在 `deps.routes` 加入 `{ "method": "GET", "path": "/attendance", "name": "runtime.socket.query" }`。运行时负责处理，模块无需登记 `handles`。

查询返回数组，每项有 `slot`、`module`、`plug`、`state`、`attempts`、`rejectionCount`、`lastMountedAt`。`lastMountedAt` 是最近一次成功装配的 ISO 时间，从未成功时为 `null`。考勤项有错误原因时包含 `error`。可用 `{ slot, module }` 或 `?slot=work&module=tasks` 筛选，结果仍为数组。参数 `deps` 和单次拒绝记录不进入查询答复。

## 栏位约束、日期和列表

- `string` 支持 `minLength`、`maxLength` 和 `pattern`。长度按 Unicode 字素计数，一个中文字符或一个组合表情都算一个。正则按 Unicode 模式编译，写错时真源检查会指出栏位。
- `number` 支持包含端点的 `min`、`max` 和 `integer: true`。
- `date` 接收真实的 `YYYY-MM-DD` 日期。`datetime` 接收以 `T` 连接日期和时间且带 `Z` 或 `±HH:MM` 时区的 ISO 值。两者都按字符串保存。
- `business.json` 用 `"compare": [["startDate", "<=", "dueDate"]]` 比较两个同类型的 `number`、`date` 或 `datetime` 栏位，支持 `<`、`<=`、`>`、`>=`。比较按完整的新建或更新结果执行，时间按实际时刻比较。任一栏未填或为 `null` 时跳过，CRUD 会把参与比较栏位的空字符串视为 `null`。
- `list` 支持 `minItems`、`maxItems` 和递归的 `items`。例如 `{ "type": "list", "items": { "type": "string", "minLength": 1 } }`。错误路径按零起始下标定位，例如 `revisions.2.size`。列表引用在保存时校验编号与目标种类，不参与删除连带规则。
- `appendOnly: true` 要求更新后原有列表项的内容与位置都保持一致，允许在末尾添加。创建记录时可直接填入初始列表。改动或删除已有项返回 `409 CONFLICT`，标出第一个变化的下标。

## 真源键名单

业务规则引用的栏位必须存在于实体定义中。生命周期栏位是 `enum` 时，初始值、流转来源与目标以及状态规则的状态名都必须属于该枚举。

`npm run check` 和启动都检查真源的未知键，一次列出所有发现的问题，定位到文件和对象。允许的 `description` 须为字符串，并作为元数据保存在模型根、子系统、模块、装配条目及类型定义中。自定义插头的 `deps`、字段默认值和时钟事件载荷由各自的契约解释，未知键检查只检查外层声明。

| 文件与对象 | 允许的键 |
| --- | --- |
| `kind.json` 根 | `id`、`kinds`、`values`、`subsystems`、`eventVerbs`、`description` |
| `kinds[]` 类别 | `id`、`extends`、`fields`、`description` |
| 类别或值类型的 `fields` | 字典，键为栏位名 |
| 栏位定义 | `type`、`required`、`default`、`values`、`kind`、`to`、`description`、`minLength`、`maxLength`、`pattern`、`min`、`max`、`integer`、`items`、`minItems`、`maxItems`、`appendOnly` |
| 列表的 `items` | 递归采用栏位定义的键，`default` 设在外层栏位 |
| `values` | 字典，键为值类型名 |
| 值类型定义 | `fields` |
| `subsystems[]` 子系统 | `id`、`layer`、`modules`、`description` |
| `modules[]` 模块 | `id`、`kind`、`entities`、`crud`、`crudSends`、`handles`、`publishes`、`subscribes`、`sends`、`description` |
| `crudSends` | 字典，键为已登记所有权的实体类型名 |
| `business.json` 根 | 字典，键为已登记所有权的实体类型名 |
| 实体业务规则 | `compare`、`unique`、`states`、`exclusive`、`parent`、`lifecycle`、`references` |
| `states` | 字典，键为状态名 |
| 单个状态规则 | `required`、`readOnly` |
| `lifecycle` | `field`、`initial`、`transitions` |
| `transitions` | 字典，键为迁出状态名 |
| `references` | 字典，键为实体的 `ref` 栏位名，值为 `clear`、`cascade` 或 `restrict` |
| `mounts.json` 装配条目 | `slot`、`module`、`plug`、`file`、`deps`、`description` |
| `base:clock` 的 `deps` | `schedules` |
| 时钟计划 | `name`、`payload`、`at`、`afterMs`、`everyMs`、`times` |
| `kind:web` 的 `deps` | `routes`、`maxBodyBytes` |
| 网关路由 | `method`、`path`、`name`、`subsystem`、`entity`、`operation` |
| `base:crud` 的 `deps` | 可省略或传空对象，运行参数由宿主注入 |
| 自定义插头的 `deps` | 由该插头定义 |
