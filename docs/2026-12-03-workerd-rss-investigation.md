# workerd 本地压力内存定位

日期：2026-12-01。最终环境：Windows 11 26200、i9-13900KF（24 核 / 32 线程）、约 64 GiB 内存、Node 24.19.0、Wrangler 4.170.0、Miniflare 5.20261129.0-beta、workerd 1.20261129.1。使用官方锁定运行时，保留完整 Wrangler 开发链路、本地 D1/R2 和现有私有配置；未部署生产。

## 当前结论与验收状态

**本地 RSS 验收通过，512 MiB 单进程预算保持不变。** 最终统一配置完成两轮固定负载和一轮全天空轮询请求量重放。此前默认运行策略的超限证据保留，不能将本次结果表述为全部原生内存问题已经根治或生产内存已经验证。

| 最终运行 | 墙钟时长 | 累计 workerd CPU / 预算 | 单进程生命周期 RSS / 512 MiB | 并发采样 RSS / 768 MiB |
|---|---:|---:|---:|---:|
| 固定负载第 1 轮 | 102.77 秒 | 33.09 / 60 秒 | 378.9 MiB | 471.6 MiB |
| 固定负载第 2 轮 | 89.15 秒 | 29.41 / 60 秒 | 383.2 MiB | 484.3 MiB |
| 全天空轮询请求量重放 | 170.41 秒 | 126.36 / 230.4 秒 | 449.8 MiB | 727.8 MiB |

固定负载每轮包含 754 / 1508 个素材、8 个客户端、真实正文和私有 / S3 托管关系、10,000 条历史建议、清理与恢复、25 MiB 附件完整字节生命周期、8 路并发 1 MiB 上传及细分流故障；1508 档在这些操作后继续 512 个无变化周期。长模式保留 1508 档全部前置业务，再在同一运行时完成 2880 轮 × 8 设备，即 23,040 个周期 / 46,080 次 HTTP 请求。没有主动 GC、进程轮换、删减业务负载或插入休眠。

长模式是 8 设备每 30 秒检查一天的**请求数量压缩重放**，不是墙钟运行 24 小时，也不是全天混合业务重放。它新增独立的 10 ms workerd CPU / 设备周期预算，共 230.4 秒，包含启动、业务前置和最大附件；该预算在长实验开始前制定。原固定模式的 60 秒 CPU、512 MiB 单进程及 768 MiB 并发门槛均未改变。

原业务 HTTP P99 在最终两轮中最高 38.31 ms，长模式 28.29 ms；无变化请求 P99 最高 44.39 ms，均独立检查原 1000 ms 门槛，新增空请求不稀释原业务分位数。长模式的空轮询阶段约 122.63 秒，约 375.8 个 HTTP 请求 / 秒。最大附件延迟单独记录，不混入元数据 P99。独立 inspector 运行的主 Worker 堆峰值 25,171,920 字节（24.0 MiB），低于原 96 MiB 预算。

CPU 和 RSS 只计本次 runner 的 workerd 子进程，包含本地 D1/R2、开发代理与启动，排除 Node 驱动及其他应用。单进程使用 Windows 退出后的生命周期峰值，并发使用工作集采样；不同进程峰值之和不等于同时峰值。单个 Worker 堆不等于整个进程 RSS。

## 最终实现与运行策略

- 认证与同步时钟、GC 快照合并为一次索引查询，请求内复用；无变化 feed 在这个新鲜快照上返回 304。没有跨请求缓存授权或版本，写入、删除及恢复仍在原子提交时复查。只缓存最多 128 个曾有效 token 的纯 SHA-256 运算结果，撤销设备仍实时查库。
- D1 单语句使用 `.all()`，多语句仍使用原子 `.batch()`；真实 SQLite 回归验证失败时回滚。无变化周期由 10 行降为 6 行读取，仍是 2 个 HTTP 请求、0 写入、不扫描实体或副本图。
- 原生摘要校验采用等待式读写，对细碎输入最多用 64 KiB 暂存块合并，较大块直接交给摘要流；复用暂存块前必须等写入结束。4 MiB + 17 字节、32,769 次读取只需 65 次摘要写入。保留混合块顺序、完整摘要、长度和清理断言。
- 压测使用实际 TCP HTTP 调用原 `/v1/` 路由，每条 SQL 仍记录执行次数、扫描行、写入、耗时和关联表。移除原测试 RPC 的第二次响应封装及整段 SQL 回传，原业务请求、数据、索引与资源断言继续保留。
- 本地统一入口 `scripts/local-runtime.mjs` 默认向子 workerd 设置 `--optimize-for-size`。`dev:worker`、`test`、`test:native` 和 OS 资源脚本使用同一入口；生产 `start`、`deploy` 及私有配置不变。保留用户显式 optimize / max-semi-space 策略和其他参数，重复预加载不重复追加。资源脚本记录实际组合参数，并在运行前后核对。

该 V8 参数是常规内存优先策略，会改变年轻代分配；锁定 V8 的定义包含 `max_semi_space_size=1` 的强制蕴含，见 [V8 15.9.128.39 定义](https://github.com/v8/v8/blob/15.9.128.39/src/flags/flag-definitions.h)。它不是应用主动 GC，也不代表 Cloudflare 生产采用相同参数。下列验收结果只对应记录的本地配置；显式覆盖参数仍须通过同一资源门槛。

官方运行时升级后的默认策略虽能通过较短负载，在相同长模式仍超过 512 MiB。单独启用 BODY_BUFFER_EXTERNAL_MEMORY autogate 的长实验也失败，完整生命周期峰值 870,211,584 字节，因此最终方案不启用该 gate。上游 [body memory accounting](https://github.com/cloudflare/workerd/pull/8828) 虽已进入锁定版本，但受默认关闭的正向 gate 控制；[默认 loading / idle GC 调整](https://github.com/cloudflare/workerd/commit/6d761eaa23d24cecd85844d2fccac29149572bd6) 也不足以单独保证本负载的 RSS。直连 workerd 仅用于对照，最终继续使用完整 Wrangler 拓扑，没有引入额外 loader 或依赖。

## 历史定位基线

下面的数据来自本轮优化前的 Wrangler 4.164.0 / workerd 1.20261117.1，保留用于解释定位过程，不作为当前通过结果：固定业务 CPU 35.578125 秒，生命周期 RSS 617,484,288 字节（588.9 MiB），并发采样 751,329,280 字节，主 Worker 堆 42,788,250 字节。该次业务通过、RSS 失败。

## 流校验的逐块保留链

`apps/sync-server/src/image-gc-store.ts` 的 `verifyBytes` 使用原生 `crypto.DigestStream` 验证长度及摘要。原实现通过长度检查 `TransformStream` 再 `pipeTo` 摘要流；JS backed 流路径可能将每次管线迭代的 Promise 连成一直保留到结束的链。上游 [workerd #8901](https://github.com/cloudflare/workerd/issues/8901) 描述了相同机制；截至本次核验，对应 [PR #8962](https://github.com/cloudflare/workerd/pull/8962) 仍为 Draft，不能假定锁定版本已修复。

应用实现改为逐块等待读取及摘要写入，保留背压、长度限制和摘要检查。失败时取消源、终止写入，等待清理完成后释放双方锁；调用方不会在后台清理尚未结束时收到最终失败。原有认证、epoch、generation 和发布前读回校验继续生效。未替换使用原生快速路径的其他管线。

受控对照使用相同的 4 MiB 内容、128 字节块、32,768 次读取，暂停在第 16,384 块。仅在隔离诊断中通过堆快照触发 GC，比较此时仍存活的 JS 堆：

| 实现 | 相同暂停点的 GC 后存活堆 |
|---|---:|
| 原管线 | 3,484,944 字节 |
| 逐块循环 | 346,368 字节 |

存活堆降低约 90%。两种实现均完成全部字节和摘要校验；这个结果说明中途保留链减少，不能换算为整个压力过程 RSS 的降低幅度。未 GC 的瞬时堆还受垃圾回收时机影响。

正式回归在原有最大附件和并发上传之后执行细分流，避免新增操作改变之前负载的回收时机。正向案例验证全部 32,768 块被消费；超长流、截断、源读取错误和错摘要均断言错误语义及流锁释放。新增测试路由仅存在于带测试认证的隔离 Worker。

## 裸运行时的可回收持有

为排除业务图、SQL、D1/R2 与 Wrangler 代理本身，直接运行同一锁定 workerd 二进制，使用只返回 `ok` 的目标 Worker。另一个模式增加一层 Worker service binding，调用方完整消费每个响应。实测工作集如下：

| 目标 Worker 累计处理请求数 | HTTP 直接到目标 | 经 Worker 调用目标 |
|---:|---:|---:|
| 开始前 | 28.1 MiB | 28.8 MiB |
| 4,000 | 51.4 MiB | 74.2 MiB |
| 8,000 | 60.0 MiB | 121.5 MiB |
| 12,000 | 76.1 MiB | 149.1 MiB |
| 16,000 | 86.4 MiB | 197.8 MiB |
| 20,000 | 102.4 MiB | 240.5 MiB |

桥接模式负载结束后，仅在诊断中分别对调用与目标 isolate 执行堆快照，工作集依次降至约 154.0 / 48.2 MiB。表明大量占用可以回收，且无需应用、SQL 或对象存储也能出现积累。这与上游 [workerd #6894](https://github.com/cloudflare/workerd/issues/6894) 的跨 Worker 请求回收问题一致，支持运行时存在贡献；本次未对全部原生对象逐项归因，不能声称正式负载的全部超额 RSS 均来自该问题。两种模式的内部调用次数及节奏不同，也不能将表中差额作为每个请求的固定成本。

另做完全关闭 runtime inspector 的完整负载，采样 RSS 仍约 611.5 MB；关闭 observability 的负载仍约 629.5 MB。这两项诊断排除了“关闭 inspector 或日志配置即可解决”的假设，读数来自旧采样方式，不能用于最终预算验收或精确幅度比较。

这些诊断与正式验收隔离；正式验收不使用诊断 GC、进程轮换或删减业务负载。

## 生命周期峰值补读

原资源脚本轮询进程工作集，可能漏掉进程退出前的短峰。`apps/sync-server/scripts/measure-image-gc.ps1` 现在持有每个目标进程的原生句柄，退出后通过 Windows `GetProcessMemoryInfo` 读取生命周期峰值；补读失败直接拒绝验收。

一个分配并触及 128 MiB 后快速退出的探针验证：进程结束后当前工作集只有 118,784 字节，生命周期峰值仍能读出 194,080,768 字节。同一次正式压力运行中，主进程轮询峰值 586,158,080 字节，生命周期峰值为 617,484,288 字节，轮询漏掉约 29.9 MiB。阶段标签仍只对应采样峰值，不能定位真实生命周期峰值的时点。

因此，先前仅靠轮询得到的较低值不再作为最终资源通过或整体优化幅度的依据。资源门槛保持不变。

## 证据与复现

`output/current-rss-optimization.txt` 指向当前验收目录，`review-target-policy.json` 记录冻结代码身份：

- `functional-policy.log`：114 项通过、1 项按条件跳过；`native-policy.log`：18 个真实 Rust 客户端案例全部通过。
- `heap-policy.log`：1508 档堆、实际原生摘要路径及故障回归通过。
- `policy-pressure-1/`、`policy-pressure-2/`、`policy-daily-idle/`：最终正式负载、生命周期 CPU/RSS、实际 V8 参数及前后指纹、89 项源码和运行时文件清单。
- `accepted-resource-results.json`：三轮门槛及源码/参数新鲜度校验，保留 SQL、存储 I/O、分位数和每日模型。
- `daily-idle-replay-fixed/`：默认策略长模式超限后主动结束的失败证据，不是完整请求量通过；`daily-idle-body-accounting/`：单 gate 完整长模式资源失败。
- `host-environment.json`、`final-inventory.json`、`review-result-policy.json`：环境、保留检查及最终独立复核。

`output/current-rss-investigation.txt` 保留历史 `bare-direct-2/`、`bare-bridge-2/`、逐块暂停点堆对照、生命周期计数探针及旧 RSS 失败记录。

从仓库根目录执行，使用新的空输出目录：

```powershell
./apps/sync-server/scripts/measure-image-gc.ps1 -OutputDirectory C:/Temp/wcb-resource-fixed
./apps/sync-server/scripts/measure-image-gc.ps1 -DailyIdleReplay -OutputDirectory C:/Temp/wcb-resource-daily
```

OS 运行没有附加外部堆采样客户端，Wrangler 内部 inspector 保持启用。单独堆采样不能替代 RSS 验收。每日累计 D1 / 网络 / 存储模型与迁移保留验证见 [性能与资源验收](2026-12-03-client-planned-sync-validation.md)。Windows 为实际运行结果，macOS 未做资源实测。本次未连接或部署生产，未提交、推送或重启日常客户端。
