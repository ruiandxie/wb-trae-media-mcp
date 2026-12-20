# Rea 使用记录

版本 `rea@6.7.0`（npm 全局包 `rea-agents`，命令 `rea`）。

## 用到的命令

| 命令 | 结果 |
|---|---|
| `rea extract-artifact <app.asar> --out … --format json` | 解包 WorkBuddy 的 `app.asar`。校验到 `conpty.node` 时完整性不匹配而中止，加 `--integrity-policy record-and-continue` 后继续；最后停在 `cli/node_modules/koffi/build/koffi/darwin_arm64/koffi.node`（unpacked 文件不在归档里）报错退出，输出见 `_rea/wb-extract.json`。之后改用 `@electron/asar` 完成解包 |
| `rea analyze-javascript-application <解包目录>` | 对解包结果做全量静态分析。10307 个文件 11 分钟只处理了 728 个，产出 `_rea/wb-analyze.json`（中途停掉，349 MB，不完整），于是改为直接定位目标模块 |
| `rea inspect-electron-fuses <exe>` | 读 Electron fuse 字节。随后实测 `ELECTRON_RUN_AS_NODE=1` 在 `WorkBuddy-app.exe` 上可用 |
| `--format json`、`--filter-output`、`--llms` | 输出控制 |

## 没用上的

- `rea decompile`：本机没有配置 Ghidra / IDA 这类 native 反编译 provider。
- `rea capture-electron-scenario` 等动态捕获：会拉起厂商应用，不想动正在运行的 WorkBuddy。

## 自己补的工具（`tools/`）

Rea 对 JS 这层够用，但 Miora 协议在一个巨大的单行 bundle 里，全量分析太慢；harness.dll 是 379 MB 的 Rust PE，又没有反编译器。所以写了几个小脚本：

| 脚本 | 用途 |
|---|---|
| `ctx.mjs` | 在巨型单行文件里按正则打印上下文：`node tools/ctx.mjs <file> <regex> [before] [after] [max]` |
| `webpack-module.mjs` | 按 webpack 模块 id 抽出单个模块并格式化（产出 `_rea/snippets/*.js`） |
| `find-alias-usage.mjs` | 找压缩后别名函数的调用点 |
| `pe-xref.mjs` | 在 PE 里找引用某个字符串的 RIP 相对寻址指令；`--ptr` 再多解一跳指针表 |
| `pe-read.mjs` / `pe-disasm.mjs` / `pe-callers.mjs` | 按 VA 读字节、带字符串注释的 objdump 反汇编、找 `call rel32` 的调用者 |
| `_rea/trae-harness-strings.txt` | harness.dll 的字符串表（26 MB），先在这里找字段名和路径，再用上面的脚本定位 |

## 坑

- Git Bash 会把 `/capabilities` 这种以 `/` 开头的参数转成 Windows 路径，造成误导性的 404；加 `MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'`。
- heredoc 和 `node -e` 里的反斜杠容易被吃掉，脚本一律写成文件。
- objdump 的输出是 CRLF，按行解析前先去掉 `\r`。
- `rg -E` 不是指定正则语法而是编码参数；模式用 `-e`。
