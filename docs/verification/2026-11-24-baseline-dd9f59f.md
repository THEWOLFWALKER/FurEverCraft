# 基线验证记录：dd9f59f（2026-11-24）

- 基线提交：`dd9f59fe5be5b63fd08332ab6f66a0d58fde0245`
- 基线标签：`baseline/v0.3-dd9f59f-verified-2026-11-24`
- 来源：`fj3geu.zip`，SHA256 `ec32517274bc50f7c48a14332a5f78e96c545b6fef88ed64717b378b6756be06`，与 `~/_incoming/fj3geu` 解压内容逐文件一致
- 代码树哈希：`2d7d7ace60d1536a92b25cf4761654cb7b8605b4`（验证前后不变，工作区无改动）
- 运行环境：Node v22.23.4（与 START-HERE.md、CI `offline.yml` 要求的 Node 22 一致）

## 执行的检查

| 步骤 | 结果 |
|---|---|
| `npm ci` | 通过 |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过 |
| `npm run test:offline -- --maxWorkers=1 --minWorkers=1` | 通过 |

测试摘要：

```
 Test Files  86 passed (86)
      Tests  791 passed | 6 skipped (797)
```

## 范围说明

- 只证明本机离线结果，不等于 CI/线上/live 兼容（见 REMAINING.md）。
- `bk/takeover`（c56da5e）、`bk/v03` 两个备份分支原样保留，没有合入。
- handoff 副本里的 Node 22 锁定改动（.nvmrc、engines、setup 预检）没有合入。
