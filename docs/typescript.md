# TypeScript 约定

**新代码一律用 TypeScript 写**。已有的 `.js` / `.jsx` 不做全量迁移，原样留着；只有新文件、以及被大幅重写的旧文件才转成 TS。

类型检查是硬门槛：改完代码要跑通下面两条，TS 不只是写给人看的装饰。

```bash
npm run typecheck                                   # 根目录：daemon / CLI / hooks / relay 与它们的测试
cd packages/server/frontend && npm run typecheck    # 前端
```

## 1. 后端：Node 直接跑 `.mts`，没有构建步骤

适用目录：`lib/`、`bin/`、`hooks/`、`packages/server/`、根目录 `tests/`、`packages/server/tests/`。

| 规则 | 写法 |
|---|---|
| 扩展名 | `.mts`（ESM）；测试 `*.test.mts`，仍然用 `node:test` |
| 模块语法 | `import` / `export`；import 路径写全扩展名（`'./session-folders.mts'`、`'../../lib/atomic-file.js'`） |
| 只用可擦除的语法 | 不用 `enum`、`namespace`、构造函数参数属性（`constructor(private x)`）、装饰器。要枚举就用字面量联合类型加 `as const` 对象 |
| 类型的导入 | 必须写 `import type { … }`，或 `import { type X }` |
| 不用顶层 await | 否则旧的 CommonJS 文件没法同步 `require` 它（见 4.1） |
| 当前目录 | `import.meta.dirname` / `import.meta.filename`，没有 `__dirname` |

### 为什么不引入构建

Node 从 22.18.0 起默认开启 type stripping：运行 `.ts` / `.mts` 时只把类型注解擦掉（换成空白，行列号不变），不做任何转换，也不读 `tsconfig.json`
（官方文档 [Modules: TypeScript](https://nodejs.org/docs/latest-v22.x/api/typescript.html)，History 一栏的 v22.18.0「Type stripping is enabled by default」）。所以：

- 部署照旧是「把文件 rsync 过去、重启进程」，不多一个产物目录，也不会出现「改了源码忘了重新编译」的线上事故；
- 报错栈里的行号就是源码的行号，不需要 source map；
- 代价是只能用「擦掉就是合法 JS」的语法，这正是 tsconfig 里 `erasableSyntaxOnly` 管的事，写错了 typecheck 会报，Node 运行时也会直接报 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。

### 最低 Node 版本：22.18

根目录 `package.json` 的 `engines.node` 是 `>=22.18`。低于这个版本的 Node 认不出 `.mts` 里的类型注解，relay 启动时 `require('./session-folders.mts')` 就会失败、整个进程起不来。
Node 20 已经停止维护，升级前先确认 relay 所在机器和每台开发机的 `node --version`。

## 2. 前端：`.ts` / `.tsx`

适用目录：`packages/server/frontend/`。新文件写 `.ts` / `.tsx`，测试写 `*.test.ts` / `*.test.tsx`（`vitest.config.js` 的 include 四种后缀都收）。
import 照旧不写扩展名（`'./useProjectFolders'`），由 Vite 解析。

**Vite 只剥类型、不做类型检查**：类型写错了照样能构建、能跑。前端那 45 个早就存在的像素引擎 `.ts` / `.tsx` 在接入 typecheck 之前从来没被检查过，
第一次检查就查出一处写错的 import 路径（`pixel-constants.ts` 里的 `./office/types.js`，目录其实叫 `pixel-office/`）——类型导入在构建时被擦掉，所以运行时一直没暴露，那个类型只是悄悄变成了 any。

## 3. 两份 tsconfig

两份都只检查、不产出文件（`noEmit`），都开 `strict`。

| 选项 | 根 `tsconfig.json`（后端） | `packages/server/frontend/tsconfig.json` | 为什么 |
|---|---|---|---|
| `module` / `moduleResolution` | `nodenext` | `esnext` / `bundler` | 后端按 Node 自己的规则解析（`.mts` 是 ESM，`.js` 看最近的 `package.json`，本仓库是 CommonJS）；前端由 Vite 解析 |
| `allowImportingTsExtensions` | 开 | 开 | 允许 import 里写 `.mts` / `.ts`（Node 运行时要求写真实扩展名；不产出文件，所以不用改写扩展名） |
| `erasableSyntaxOnly` | 开 | 开 | Node 和 Vite 都只擦类型，需要生成代码的 TS 语法一律报错 |
| `verbatimModuleSyntax` | 开 | 开 | 逼着类型导入写 `import type`：擦类型的工具不知道哪个名字只是类型，不写的话运行时会去找一个不存在的导出 |
| `allowJs` + `checkJs: false` | 开 | 开 | 新 TS 文件 import 旧 JS 时能从 JS 推断出类型，但旧 JS 本身不检查（全量检查旧 JS 是另一件事，不在这次范围里） |
| `skipLibCheck` | 开 | 开 | 不检查 `node_modules` 里的 `.d.ts` |
| 其它 | `types: ["node"]`、`target: es2022` + Node 22 的 lib | `jsx: react-jsx`、`types: ["vite/client"]`、`lib` 含 DOM | |
| `include` | 后端各目录下的 `**/*.mts` | `src`、`tests` 下的 `.ts` / `.tsx` | 只把 TS 文件当入口；它们 import 到的 JS 会被读进来做类型推断 |

### TypeScript 7 与 6 并存

`tsc` 用的是 TypeScript 7（Go 重写的原生编译器，比 6 快一个数量级）。但 TypeScript 7.0 还没有稳定的编程接口（官方说 7.1 才有），
依赖它的工具（前端的 `typescript-eslint`，peerDependencies 要求 `typescript <6.1`）还用不了 7。照 TypeScript 7.0 发布说明里给的办法，前端的 `package.json` 用 npm 别名并装两份：

```jsonc
"typescript": "npm:@typescript/typescript6@^6.0.2",       // 官方的 6.0 兼容包：给 typescript-eslint 从 "typescript" 这个名字 import
"typescript-7": "npm:typescript@^7.0.2"                   // 提供 tsc（typecheck 用它）
```

7.0 那份的别名**不能**叫发布说明里写的 `@typescript/native`：`typescript-eslint` 8.74 起把 `@typescript/native` 声明成可选的 peer 依赖，
要求 `>=7.1.0-dev`（给它实验性的 tsgo 后端用）。装着 7.0.2 就是一条不满足的可选 peer，npm 11 照样接受这份锁文件，
npm 10（Node 22 自带的那个）却要在四个 `@typescript-eslint/*` 底下各补装一份 7.1 的 dev 版，于是 `npm ci` 报
`Missing: @typescript/native@7.1.0-dev… from lock file` 直接失败（2026-11-30 CI 三个 job 全挂在这一步）。换个不撞名的别名，两个 npm 版本都认。

根目录没有 eslint，直接装 `typescript@^7`。等 `typescript-eslint` 支持 7 之后，前端去掉别名、和根目录一样直接装 `typescript` 即可。

## 4. 旧 JS 与新 TS 互相引用

### 4.1 旧 CommonJS 引新 `.mts`

```js
// packages/server/relay.js（CommonJS）
const projectFolders = require('./session-folders.mts');
projectFolders.listFolders(username);
```

- 拿到的是模块命名空间对象：具名导出直接用，`export default` 要写 `.default`。所以新模块**优先用具名导出**。
- 新模块里有顶层 await 时 `require` 会抛 `ERR_REQUIRE_ASYNC_MODULE`，所以不许用。需要异步初始化就导出一个 `async function init()` 让调用方去 await。
- 同一个 `.mts` 被 `require` 和 `import` 时是**同一个模块实例**（ESM 缓存只有一份），模块里的状态（比如 session-folders 的内存缓存）不会分裂成两份。

### 4.2 新 `.mts` 引旧 CommonJS

```ts
import atomicFile from '../../lib/atomic-file.js';   // 默认导入 = 那个文件的 module.exports
const { writeFileAtomic } = atomicFile;
```

- 用默认导入再解构，不要写 `import { writeFileAtomic } from …`：CJS 的具名导出要靠 Node 静态分析源码猜出来，写法稍微动态一点就猜不到，而类型检查不会替你发现这一点。
- 被引用的旧 JS 不会被检查，但会被读来推断类型；推断不出来的地方是 `any`，用到时在 TS 这边把类型写清楚。

### 4.3 前端：TS 里用旧 JS 组件

TypeScript 从 JS 组件的解构参数推断 props 时有两个坑（以 `SessionTabs.jsx` 为例）：

- **没写默认值的每个 prop 都被当成必填**（`memo()` 包过的组件尤其如此）。TS 调用方只传几个就会报缺属性。
- **默认值决定类型**：`projectFolders = null` 会被推成「只能是 null」，传数组反而报错。

处理办法，按优先级：

1. 在旧 JS 里补 JSDoc，把真实的类型写出来——它不改运行时行为，TS 调用方马上受益。
   例：`ProfileEditor` 的 `@param` 标出 `onClose`、`onBusyChange` 可选；`SessionTabs` 的默认值写成
   `projectFolders = /** @type {import('./useProjectFolders').ProjectFolder[] | null} */ (null)`。
   共用的数据结构可以在 JS 里用 `@typedef` 声明，TS 用 `import type` 引用（例：`profile.js` 的 `Profile`）。
2. 测试里只给少数几个 prop 时，在**一处**把 props 放宽成可选：
   `const Tabs = SessionTabs as ComponentType<Partial<ComponentProps<typeof SessionTabs>>>`，值的类型照样检查。
3. 不用 `any`、不用 `@ts-nocheck`；确实绕不过去的个别 `@ts-expect-error` 要在同一行写明原因。

### 4.4 其它要知道的

- **`node_modules` 里的 TS 文件 Node 不剥类型**（报 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），这是 Node 有意的限制。
  所以**现在的方案下「从 npm 包启动 relay」跑不通**：把 `npm pack` 打出的包解到 `node_modules/hare/` 下，
  `require('hare/packages/server/session-folders.mts')` 在 Node 22.18 和 25 上都直接报这个错（2026-11-30 实测）；
  另外 `packages/server` 的依赖（express、sql.js 等）也不在根 `package.json` 里。
  所以 **Hare 不发 npm 包**，「无构建」的约定在发布时也不变：发的是 GitHub Release 整包（`scripts/pack-release.mts`），
  安装脚本把它解到 `<HARE_PREFIX>/versions/<版本>/` 下 —— 那里不在 `node_modules` 里，`.mts` 照常由 Node 剥类型直接跑；
  git 检出的运行方式也照旧。结论与理由见 [install.md](install.md) 第 8 节。
  整包里的文件就是 `package.json` 的 `files` 白名单，所以它仍然要装得下 CLI 与 relay 引用到的每个文件（`tests/package-files.test.mts` 核对）。
- Node 运行时**不读 tsconfig**：`paths` 别名之类只影响类型检查、不影响运行，所以不要用。
- 测试脚本：根目录与 `packages/server` 的 `npm test` 是 `node --test --test-reporter=spec --test-timeout=<毫秒> "tests/*.test.js" "tests/*.test.mts"`，两种后缀都跑（不指定 spec，Node 22 在 CI 里输出 TAP，`t.waitFor` 超时只有一句 `waitFor() timed out`，看不到最后一次断言差在哪）。根目录的经 `tests/run.mts` 启动，参数原样交给 `node --test`：
  浏览器用例要的前端只构建一次，各测试文件共用，跑完删掉；源文件变了就重新构建。单独跑一个文件（`node --test tests/<名字>`）时它自己构建。
  单条用例的超时兜底：根目录 240 秒（最慢的端到端用例——真 opencode 的跨机迁移——在 Linux 上约 110 秒），`packages/server` 60 秒（最慢约 3.5 秒）。
  挂死的用例会报「test timed out」并点名，而不是整步没有输出；新写的用例比这还慢就拆开，别调大这个数。
- 前端 eslint 对 `.ts` / `.tsx` 用 `typescript-eslint` 官方 `recommended`（flat config，见 `packages/server/frontend/eslint.config.js`）。
- 部署：`.mts` 和 `.js` 一样直接同步过去，没有编译产物。部署清单里列文件名的地方（如 `package.json` 的 `files`）要写 `.mts` 的真实文件名。
