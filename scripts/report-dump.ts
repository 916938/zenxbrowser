/**
 * 读侧口径参照 dump（读侧契约 Phase 1，见 hub 仓库 docs/ZENX_REPORT_CONTRACT.md）。
 *
 * 把 db.ts / report.ts 的五个读侧口径函数对指定账本跑一遍，输出 JSON 到 stdout。
 * hub 的 Python 实现（src/zenx_report/store.py）以本脚本为对齐参照物：
 * tests/test_zenx_report_alignment.py 在本机（zenx 仓库 + node 可用）逐字段比对，
 * zenx 改读侧口径导致两边漂移时测试变红。
 *
 * 用法：node scripts/report-dump.ts <checkin.db 路径>
 * 注意：本脚本只读账本；不依赖 ZENX_HOME（不输出 boundAccounts——那是账号目录
 * 对照，不是统计口径）。
 */
import { balanceSeries, dailyTotals, listCheckins, summarizeAccounts } from "../src/db.ts";
import { rangeReport } from "../src/report.ts";

const dbFile = process.argv[2];
if (!dbFile) {
  process.stderr.write("usage: node scripts/report-dump.ts <checkin.db>\n");
  process.exit(2);
}

const out = {
  summary: summarizeAccounts(dbFile),
  checkins: listCheckins({ limit: 500 }, dbFile),
  series: balanceSeries(dbFile),
  ranges: rangeReport(dbFile),
  daily: dailyTotals({}, dbFile),
};
process.stdout.write(JSON.stringify(out, null, 1));
