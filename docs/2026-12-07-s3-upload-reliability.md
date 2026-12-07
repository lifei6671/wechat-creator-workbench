# S3 图片传输与故障诊断

图片上传和下载使用 AWS SDK 的 Standard 重试策略，每个请求最多尝试 3 次（首次请求加 2 次重试），由 SDK 判断网络故障、限流和可重试的服务端错误，并执行带随机抖动的退避。权限或签名错误不自动重试。连接超时仍为 5 秒，单个 SDK 操作的总超时仍为 25 秒，包含重试等待；下载整体也受 25 秒限制。退出时沿用上传队列的取消机制。

客户端按 endpoint、region、凭据和超时复用，最多保留 4 个客户端，最近使用的优先保留。切换桶可以共享连接池；更换凭据、区域、地址或超时会创建相应的新客户端。缓存键仅保存凭据参与计算的摘要，缓存不写磁盘。

普通图片上传继续向相同 key 写入相同字节，保留主动重新压缩后覆盖旧图片的行为。对于启用版本控制的桶，普通 PUT 重试可能形成相同内容的历史版本。参与图片生命周期管理的生成图片使用不可变 key，并带 `If-None-Match: *`：响应丢失后重试若返回 412，必须核验对象的副本 ID、generation，再由上传或恢复流程回读比对完整字节，才能登记成功。删除、复制和备份写入不自动重试。

最终失败仍通过原有错误机制返回，并保存在工作区 `content.db` 的 `jobs.error` 中。网络、超时、请求构造和下载流错误保留最多 8 层原因链，原因文本最多 2048 字符；有响应时附带 HTTP 状态和 S3 request ID，缺少 S3 ID 时使用 Cloudflare Ray ID。排查时可读取对应任务的 `id`、`error` 和 `updated_at`。任务手动重试后沿用原有状态更新规则，这不是逐次请求日志。

诊断不输出请求或响应的 Debug 内容、Authorization、凭据和服务端原始错误正文；原因链中的 HTTP URL 整体替换为 `[endpoint]`，避免记录签名参数。

实现依据：[AWS 客户端复用](https://docs.aws.amazon.com/sdk-for-rust/latest/dg/best-practices.html)、[AWS 重试](https://docs.aws.amazon.com/sdk-for-rust/latest/dg/retries.html)、[AWS 错误原因链](https://docs.aws.amazon.com/sdk-for-rust/latest/dg/error-handling.html)、[S3 条件写入](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)、[R2 条件写入与不确定结果核验](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)。

## 本地验证

Windows 上运行真实 Rust SDK，连接隔离的 loopback HTTP S3 模拟服务，不使用真实桶或工作区凭据。

```powershell
cargo test --manifest-path src-tauri/Cargo.toml --locked assets::s3::tests -- --nocapture --test-threads=1
cargo test --manifest-path src-tauri/Cargo.toml --locked -- --test-threads=1
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets -- -D warnings
pnpm --dir apps/sync-server run test:native r2_upload_ignores_sync_outage_and_registers_safely_after_reopen
pnpm --dir apps/sync-server run test:native managed_s3_cleanup_restores_an_inflight_generation_before_external_delivery
```

传输回归约束：100 次串行上传，每次 256 KiB，必须仅发送 100 次请求、建立 1 条 TCP 连接、上传总量 25 MiB。首次测量耗时 445 ms，p50 4.36 ms、p95 4.57 ms、p99 6.06 ms；这是本机 loopback 结果，不代表公网 TLS 或真实 R2 性能。正常路径每张图片仍为一次 PUT；持续瞬态故障时单个 PUT 的请求和上传字节最多为正常路径的 3 倍，未新增后台轮询。

故障回归覆盖：503 后成功、503 持续失败、403 不重试、删除不重放、上传写入成功后丢失响应、412 后身份冲突、真实 TCP 连接失败的原因链、URL 脱敏、凭据轮换、缓存淘汰，以及同步服务异常时独立完成图床上传。macOS 使用相同 Rust 实现，尚未进行平台实测。
