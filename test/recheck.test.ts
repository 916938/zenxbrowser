import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { insertCheckin, insertSnapshot, listCheckins } from "../src/db.ts";
import { recheckAccount } from "../src/recheck.ts";
import { readLeftovers } from "../src/leftover.ts";
import type { LaunchDependencies } from "../src/launch.ts";
import type { Browser, Runner } from "../src/core.ts";

const edge: Browser = {
  instance_id: "1234abcd", browser_name: "Edge", browser_version: "140.0",
  extension_version: "0.2.3", label: "工作账号", extension_protocol_version: "1.1", version_skew: false,
};
const account = { alias: "work", instanceId: edge.instance_id, expectedIdentity: "github_16350", boundAt: "2026-09-13T09:32:45.124Z" };

const LOGGED_IN = "Agent Router 控制台 数据看板 当前余额 $125.00 历史消耗 $10.00 G github_16350 chevron_down";
const LOGGED_OUT = "Agent Router 首页 控制台 登录 注册 Agent Router 登 录 使用 GitHub 继续 使用 LinuxDO 继续";
const GITHUB_AUTH = "Sign in to GitHub Authorize AgentRouter";

type ScriptOptions = {
  text?: string;
  browsers?: Browser[];
  evaluateStdout?: string;
  calls?: string[][];
  startExitCode?: number;
};

function runner(options: ScriptOptions = {}): Runner {
  return async (args) => {
    options.calls?.push(args);
    if (args[0] === "browsers") return { stdout: JSON.stringify(options.browsers ?? [edge]), exitCode: 0 };
    if (args[0] === "session" && args[1] === "start") {
      return { stdout: JSON.stringify({ session_id: "abcd" }), exitCode: options.startExitCode ?? 0 };
    }
    if (args[0] === "session" && args[1] === "stop") return { stdout: "", exitCode: 0 };
    if (args[0] === "navigate") return { stdout: "", exitCode: 0 };
    if (args[0] === "evaluate") {
      return { stdout: options.evaluateStdout ?? JSON.stringify({ ok: true, tab_id: 7, value: options.text ?? "" }), exitCode: 0 };
    }
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };
}

async function temporary(t: { after: (fn: () => Promise<void>) => void }) {
  const home = await mkdtemp(join(tmpdir(), "zenx-recheck-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "accounts.json"), JSON.stringify({ version: 1, accounts: [account] }));
  return { home, dbFile: join(home, "checkin.db") };
}

function record(dbFile: string, overrides: Partial<Parameters<typeof insertCheckin>[0]> = {}) {
  insertCheckin({
    time: new Date().toISOString(),
    alias: account.alias,
    instanceId: account.instanceId,
    identity: account.expectedIdentity,
    ok: true,
    balanceBefore: null,
    balanceAfter: null,
    credited: false,
    errorCode: null,
    ...overrides,
  }, dbFile);
}

const fast = { sleep: async () => {} };

test("离线时不启动窗口，只报告连接状态", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  const result = await recheckAccount(home, runner({ browsers: [], calls }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.connection, "offline");
  assert.equal(result.verdict, "unknown");
  assert.equal(result.ok, false);
  assert.ok(!calls.some((args) => args[0] === "session"), "离线不应启动隔离窗口");
});

test("账本今日已有到账记录即判为已到账", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { balanceBefore: 100, balanceAfter: 125, credited: true });
  const result = await recheckAccount(home, runner({ text: LOGGED_IN }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.ok, true);
  assert.equal(result.verdict, "credited");
  assert.equal(result.creditedToday, true);
  assert.equal(result.balance, 125);
});

test("站点显示今日已签到即判为已到账", async (t) => {
  const { home, dbFile } = await temporary(t);
  const result = await recheckAccount(home, runner({ text: `${LOGGED_IN} 今日已签到` }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.verdict, "credited");
  assert.equal(result.siteCheckedIn, true);
});

test("余额相对基线增长达到每日额度即判为已到账（补登录发放场景）", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { time: new Date(Date.now() - 86_400_000).toISOString(), balanceAfter: 1000, credited: false });
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1025.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.verdict, "credited");
  assert.equal(result.baselineBalance, 1000);
  assert.equal(result.balanceDelta, 25);
  assert.equal(result.creditedToday, false);
});

// 额度未必由 checkin 发放（login 恢复登录态也会发放）。钱领到了就不该因为记录路径
// 不同而从账本里消失，否则报表会把它当"没签到"——这正是"统计与实际不符"的一大来源。
test("确认到账但账本今天没有记录时补记一条到账记录", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { time: new Date(Date.now() - 86_400_000).toISOString(), balanceAfter: 1000, credited: false });
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1025.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.verdict, "credited");
  assert.equal(result.recorded, true);
  const rows = listCheckins({ alias: account.alias }, dbFile);
  const today = rows.find((row) => row.credited && row.balanceAfter === 1025);
  assert.ok(today, "今天应出现一条 credited 记录");
  assert.equal(today?.balanceBefore, 1000);
  assert.equal(today?.ok, true);
});

test("--record no 时不写账本", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { time: new Date(Date.now() - 86_400_000).toISOString(), balanceAfter: 1000, credited: false });
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1025.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, record: false, ...fast });
  assert.equal(result.verdict, "credited");
  assert.equal(result.recorded, false);
  assert.equal(listCheckins({ alias: account.alias }, dbFile).length, 1, "只留原来那条");
});

test("账本今天已有到账记录时不重复补记", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { balanceBefore: 100, balanceAfter: 125, credited: true });
  const result = await recheckAccount(home, runner({ text: LOGGED_IN }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.verdict, "credited");
  assert.equal(result.recorded, false);
  assert.equal(listCheckins({ alias: account.alias }, dbFile).length, 1);
});

test("已登录但无任何到账证据时判为未到账", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { time: new Date(Date.now() - 86_400_000).toISOString(), balanceAfter: 1100, credited: false });
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1100.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.ok, false);
  assert.equal(result.verdict, "not_credited");
  assert.equal(result.balanceDelta, 0);
});

test("缺少发放前余额基准时判为未到账，并在说明里讲清无法比较增量", async (t) => {
  const { home, dbFile } = await temporary(t);
  const result = await recheckAccount(home, runner({ text: LOGGED_IN }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.verdict, "not_credited");
  assert.equal(result.baselineBalance, null);
  assert.match(result.note ?? "", /缺少发放前余额基准/);
});

// ---------------------------------------------------------------------------
// 到账口径：Δ余额 + Δ消耗
//
// 余额同时被"签到发放"和"日常消耗"影响。间隔一天以上时，消耗会把余额差压到每日
// 额度以下，只用裸余额差会把已到账误判成未到账——2026-10-02 的 edge-8 就是这样：
// 基准 1126.31、当前 1147.49，裸差 21.18 < 25，但站点日志明确显示"每日签到成功
// 增加额度 $25"，差额 3.82 正是当天消耗。账本里那批账号反复报 CHECKIN_UNCONFIRMED、
// pending 永远清不掉，就是这条判据造成的。
// ---------------------------------------------------------------------------

/** 种一个"昨天"的配对快照：余额 + 站点累计消耗。日期基准随 todayIso 一起给出。 */
function snapshot(dbFile: string, time: string, balance: number, totalSpent: number) {
  insertSnapshot({
    time, alias: account.alias, instanceId: account.instanceId, identity: account.expectedIdentity,
    balance, totalSpent, ok: true, errorCode: null,
  }, dbFile);
}
const YESTERDAY = new Date(Date.now() - 86_400_000).toISOString();

test("余额差被当天消耗抵掉时，用 Δ余额 + Δ消耗 仍能确认到账（edge-8 实况）", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1126.31, 673.69);
  // 当前余额 1147.49：裸差 21.18 < 25，加上消耗增量 3.82 才是真实的 +25。
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1147.49 历史消耗 $677.51 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.balanceDelta, 21.18, "裸余额差如实报告");
  assert.equal(result.spentDelta, 3.82);
  assert.equal(result.creditDelta, 25, "Δ余额 + Δ消耗 才是真实到账");
  assert.equal(result.verdict, "credited");
  assert.equal(result.ok, true);
});

test("确认到账时补记的余额基准用配对快照，报表口径也对得上", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1126.31, 673.69);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1147.49 历史消耗 $677.51 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.recorded, true);
  const today = listCheckins({ alias: account.alias }, dbFile).find((row) => row.credited);
  assert.ok(today, "应补一条 credited 记录");
  assert.equal(today?.balanceBefore, 1126.31);
  assert.equal(today?.balanceAfter, 1147.49);
  assert.equal(today?.ok, true);
});

// 下面三条的护栏是"不臆造消耗"：spentDelta / baselineTotalSpent / creditDelta 必须如实，
// 缺一端读数就是 0 或 null，绝不能凭空补一笔消耗把增量凑到 25。
// verdict 不再要求凑满每日额度——基线是"今天开始前"，净增为正就说明今天发过钱，
// 被消耗盖掉多少不改变这个结论（见 recheck.ts 的 netGain）。旧口径要求 ≥ 25 等于
// 要求当天零消耗，正是 edge-9（2026-10-07 发放 25、消耗 14.68、净增 10.32）
// 连跑 4 次全判 CHECKIN_UNCONFIRMED 的原因。
test("没有消耗增量时不凭空加分，裸余额差为正即算到账", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1100, 100);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1120.00 历史消耗 $100.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.spentDelta, 0, "消耗没变就是 0，不许补");
  assert.equal(result.creditDelta, 20, "如实报告 20，不凑成 25");
  assert.equal(result.verdict, "credited", "净增 20 > 0，今天发过钱（其余 5 是消耗）");
});

test("站点不渲染消耗时只用余额差，不臆造消耗", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1126.31, 673.69);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1147.49 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.spentDelta, null, "读不到消耗就不算增量");
  assert.equal(result.creditDelta, 21.18, "不加 Δ消耗，如实是 21.18");
  assert.equal(result.verdict, "credited", "edge-8 实况：21.18 的净增就是被消耗盖过的 25");
});

test("没有快照（无消耗观测点）时退化为裸余额差，不臆造消耗", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { time: YESTERDAY, balanceBefore: null, balanceAfter: 1126.31, credited: false });
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1147.49 历史消耗 $677.51 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.spentDelta, null);
  assert.equal(result.baselineTotalSpent, null);
  assert.equal(result.creditDelta, 21.18);
  assert.equal(result.verdict, "credited", "没有配对消耗也认净增，不因缺数据漏判真实到账");
});

// 新口径的护栏：净增不为正就绝不能判到账。放宽的是"要满 25"，不是"有没有涨"。
test("余额与基线持平 → 未到账（净增为 0 不是发放）", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1100, 100);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1100.00 历史消耗 $100.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.balanceDelta, 0);
  assert.equal(result.verdict, "not_credited");
});

test("余额低于基线（只有消耗）→ 未到账，放宽判据不得放行", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1100, 100);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1080.00 历史消耗 $120.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.balanceDelta, -20);
  assert.equal(result.verdict, "not_credited", "净增为负，只可能是消耗");
});

// 回归（2026-10-07 edge-9 实况）：当天发放 25、消耗 14.68，净增只剩 10.32。
// 旧口径要求净增 ≥ 25 → verdict 判 not_credited，而钱确实在账上；
// 账本因此没有到账记录、pending 清不掉，同一天连跑 4 次全部报 CHECKIN_UNCONFIRMED。
test("净增远低于每日额度（被当天消耗吃掉）仍确认到账（edge-9 实况）", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1732.71, 1262.29);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1743.03 历史消耗 $1276.97 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.balanceDelta, 10.32, "裸余额差如实报告");
  assert.equal(result.spentDelta, 14.68);
  assert.equal(result.creditDelta, 25, "有配对消耗时还原出精确的 25");
  assert.equal(result.verdict, "credited");
  assert.equal(result.ok, true);
});

// 同上，但没有配对消耗可用（快照停更）：只剩 10.32 的裸差，也必须认到账。
test("没有配对消耗、净增 10.32 低于额度时仍确认到账（edge-9 退化场景）", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { time: YESTERDAY, balanceBefore: null, balanceAfter: 1732.71, credited: false });
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1743.03 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.spentDelta, null);
  assert.equal(result.creditDelta, 10.32);
  assert.equal(result.verdict, "credited", "净增为正即已发放，缺消耗读数不该漏判");
});

// 配对必须是"同一个观测点"：余额基准晚于消耗基准时，两者之间的那笔签到发放会被
// 重复算进 Δ消耗，凭空凑出第二笔额度、把没到账判成已到账。
test("余额基准晚于消耗快照时不配对，不把中间那笔发放重复计入", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, new Date(Date.now() - 3 * 86_400_000).toISOString(), 1000, 100);
  // 昨天有一笔签到（余额 1025），它比快照新：余额基准应取它，而消耗基准配不上。
  record(dbFile, { time: YESTERDAY, balanceBefore: 1000, balanceAfter: 1025, credited: true });
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1025.00 历史消耗 $100.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.baselineBalance, 1025);
  assert.equal(result.spentDelta, null, "配不上就不算 Δ消耗");
  assert.equal(result.creditDelta, 0);
});

// 基准太旧时，窗口里会包含多次发放与多日消耗，Δ余额 + Δ消耗 会把它一起算成
// "今天的到账"。宁可漏判，也不能造出这种假到账。
test("配对快照过旧（超过 48h）时放弃 Δ消耗，不把多日发放算成今天", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, new Date(Date.now() - 5 * 86_400_000).toISOString(), 900, 0);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $1000.00 历史消耗 $10.00 G github_16350 chevron_down" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.spentDelta, null, "基准过旧不算 Δ消耗");
  assert.equal(result.creditDelta, 100);
  assert.equal(result.baselineTotalSpent, null);
  assert.equal(result.verdict, "not_credited", "多日积累的正余额差不能证明今日已签到");
  assert.equal(result.recorded, undefined);
  assert.ok(!listCheckins({ alias: account.alias }, dbFile).some((row) => row.credited));
});

test("当前未登录时判为需人工登录，不给出额度结论", async (t) => {
  const { home, dbFile } = await temporary(t);
  const result = await recheckAccount(home, runner({ text: LOGGED_OUT }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.login, "logged_out");
  assert.equal(result.verdict, "logged_out");
  assert.equal(result.balance, null);
});

test("遇到 GitHub 授权页时停止判断并回传页面特征", async (t) => {
  const { home, dbFile } = await temporary(t);
  const result = await recheckAccount(home, runner({ text: GITHUB_AUTH }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.verdict, "manual_intervention");
  assert.equal(result.pageFeature, "Sign in to GitHub");
});

test("登录身份与绑定不符时判为身份不符", async (t) => {
  const { home, dbFile } = await temporary(t);
  const result = await recheckAccount(home, runner({ text: "控制台 当前余额 $100.00 G github_99999 chevron_down 今日已签到" }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.verdict, "identity_mismatch");
  assert.equal(result.ok, false);
  assert.equal(result.identityMatch, false);
});

// 输出结构一致性：新增字段时最容易漏掉提前返回的分支，调用方拿到 undefined 才知道。
// 字段一律必填（类型是 number | null，不是可选项），由类型系统兜底，这里再逐个
// verdict 实测一遍，确保每条返回路径都带上了。
const LEDGER_FIELDS = ["baselineTotalSpent", "spentDelta", "creditDelta"] as const;

test("所有 verdict 分支都返回完整到账字段，不遗漏不 undefined", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1126.31, 673.69);

  const cases: { name: string; text: string; browsers?: Browser[] }[] = [
    { name: "credited", text: "控制台 当前余额 $1147.49 历史消耗 $677.51 G github_16350 chevron_down" },
    { name: "not_credited", text: "控制台 当前余额 $1126.31 历史消耗 $673.69 G github_16350 chevron_down" },
    { name: "logged_out", text: LOGGED_OUT },
    { name: "manual_intervention", text: GITHUB_AUTH },
    { name: "identity_mismatch", text: "控制台 当前余额 $100.00 G github_99999 chevron_down" },
    { name: "unknown（离线）", text: LOGGED_IN, browsers: [] },
  ];

  for (const item of cases) {
    const result = await recheckAccount(
      home, runner({ text: item.text, browsers: item.browsers }), account.alias, 45_000,
      { dbFile, record: false, ...fast },
    );
    for (const field of LEDGER_FIELDS) {
      assert.ok(field in result, `${item.name} 分支缺少 ${field}`);
      assert.notEqual((result as Record<string, unknown>)[field], undefined, `${item.name} 分支的 ${field} 是 undefined`);
    }
  }
});

test("登出态不给出额度结论，到账派生值一并置空", async (t) => {
  const { home, dbFile } = await temporary(t);
  snapshot(dbFile, YESTERDAY, 1126.31, 673.69);
  const result = await recheckAccount(home, runner({ text: LOGGED_OUT }), account.alias, 45_000, { dbFile, record: false, ...fast });
  assert.equal(result.verdict, "logged_out");
  assert.equal(result.balance, null);
  assert.equal(result.balanceDelta, null);
  assert.equal(result.spentDelta, null, "没有当前读数，Δ消耗无从计算");
  assert.equal(result.creditDelta, null);
  assert.equal(result.baselineTotalSpent, 673.69, "账本侧的基准值照常回传，便于人工核对");
});

test("隔离窗口必定回收", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  await recheckAccount(home, runner({ text: LOGGED_IN, calls }), account.alias, 45_000, { dbFile, ...fast });
  assert.ok(calls.some((args) => args[0] === "session" && args[1] === "stop" && args[2] === "abcd"));
});

test("页面求值异常时报 RECHECK_EVAL_FAILED 且仍回收窗口", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  await assert.rejects(
    recheckAccount(home, runner({ evaluateStdout: "not-json", calls }), account.alias, 45_000, { dbFile, ...fast }),
    { code: "RECHECK_EVAL_FAILED" },
  );
  assert.ok(calls.some((args) => args[0] === "session" && args[1] === "stop"));
});

test("CLI：已到账退出码 0，未到账退出码 1", async (t) => {
  const { home, dbFile } = await temporary(t);
  record(dbFile, { balanceBefore: 100, balanceAfter: 125, credited: true });
  const lines: string[] = [];
  assert.equal(await main(["accounts", "recheck", account.alias, "--json"], { home, run: runner({ text: LOGGED_IN }), recheckDbFile: dbFile, output: (line) => lines.push(line) }), 0);
  assert.equal(JSON.parse(lines[0]).verdict, "credited");

  const other: string[] = [];
  const empty = join(home, "empty.db");
  assert.equal(await main(["accounts", "recheck", account.alias, "--json"], { home, run: runner({ text: LOGGED_IN }), recheckDbFile: empty, output: (line) => other.push(line) }), 1);
  assert.equal(JSON.parse(other[0]).verdict, "not_credited");
});

test("CLI：recheck 不接受签到专用参数", async (t) => {
  const { home, dbFile } = await temporary(t);
  const lines: string[] = [];
  assert.equal(await main(["accounts", "recheck", account.alias, "--force", "--json"], { home, run: runner(), recheckDbFile: dbFile, output: (line) => lines.push(line) }), 1);
  assert.match(lines[0], /INVALID_ARGUMENT/);
});

test("CLI：缺少别名时报错", async (t) => {
  const { home, dbFile } = await temporary(t);
  const lines: string[] = [];
  assert.equal(await main(["accounts", "recheck", "--json"], { home, run: runner(), recheckDbFile: dbFile, output: (line) => lines.push(line) }), 1);
  assert.match(lines[0], /INVALID_ARGUMENT/);
});

// ---- 离线自动拉起：与 snapshot 共用 auto-online.ts ----

type AutoState = { online: Browser[]; launched: number; closed: number; calls: string[][] };

/** 造出能通过 validatePaths 的启动配置；Edge 启动本身由替身接管。 */
async function launchFixture(t: { after: (fn: () => Promise<void>) => void }) {
  const { home, dbFile } = await temporary(t);
  const edgePath = join(home, "msedge.exe");
  const userDataDir = join(home, "User Data");
  await writeFile(edgePath, "fake executable");
  await mkdir(join(userDataDir, "Profile 1"), { recursive: true });
  await writeFile(join(userDataDir, "Profile 1", "Preferences"), "{}");
  const store = JSON.parse(await readFile(join(home, "accounts.json"), "utf8"));
  store.accounts[0].launch = { edgePath, userDataDir, profileDirectory: "Profile 1" };
  await writeFile(join(home, "accounts.json"), JSON.stringify(store));
  return { home, dbFile };
}

function autoRunner(state: AutoState, text = LOGGED_IN): Runner {
  return async (args) => {
    state.calls.push(args);
    if (args[0] === "browsers" && args[1] === "--json") return { stdout: JSON.stringify(state.online), exitCode: 0 };
    if (args[0] === "browsers" && args[1] === "close") {
      state.closed += 1;
      state.online = [];
      return { stdout: JSON.stringify({ browser_id: args[3], closed: true, windows_closed: 1, sessions_stopped: 0, disconnected: false }), exitCode: 0 };
    }
    if (args[0] === "session" && args[1] === "start") return { stdout: JSON.stringify({ session_id: "abcd" }), exitCode: 0 };
    if (args[0] === "session" && args[1] === "stop") return { stdout: "", exitCode: 0 };
    if (args[0] === "navigate") return { stdout: "", exitCode: 0 };
    if (args[0] === "evaluate") return { stdout: JSON.stringify({ ok: true, tab_id: 7, value: text }), exitCode: 0 };
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };
}

function launchDeps(state: AutoState, overrides: Partial<LaunchDependencies> = {}): LaunchDependencies {
  return {
    platform: "win32",
    freeMemory: () => 2 * 1024 ** 3,
    sleep: async () => {},
    launch: async () => { state.launched += 1; state.online = [edge]; },
    ...overrides,
  };
}

test("离线时自动拉起 Edge 完成复查，读完只关自己拉起的实例", async (t) => {
  const { home, dbFile } = await launchFixture(t);
  record(dbFile, { balanceBefore: 100, balanceAfter: 125, credited: true });
  const state: AutoState = { online: [], launched: 0, closed: 0, calls: [] };
  const result = await recheckAccount(home, autoRunner(state), account.alias, 45_000, {
    dbFile, ...fast, launchDependencies: launchDeps(state),
  });
  assert.equal(result.connection, "online");
  assert.equal(result.verdict, "credited");
  assert.equal(result.launched, true);
  assert.equal(result.closed, true);
  assert.equal(state.launched, 1, "只拉起一次");
  assert.equal(state.closed, 1);
  assert.deepEqual((await readLeftovers(home)).instances, [], "确认关闭后不留遗留追踪");
});

test("用户自己开着的 Edge 不会被复查关闭", async (t) => {
  const { home, dbFile } = await launchFixture(t);
  const state: AutoState = { online: [edge], launched: 0, closed: 0, calls: [] };
  const result = await recheckAccount(home, autoRunner(state), account.alias, 45_000, {
    dbFile, ...fast, launchDependencies: launchDeps(state),
  });
  assert.equal(result.launched, false);
  assert.equal(result.closed, undefined);
  assert.equal(state.launched, 0);
  assert.equal(state.closed, 0);
});

test("--ensure-online no 保持纯只读：不拉起、不关闭", async (t) => {
  const { home, dbFile } = await launchFixture(t);
  const state: AutoState = { online: [], launched: 0, closed: 0, calls: [] };
  const result = await recheckAccount(home, autoRunner(state), account.alias, 45_000, {
    dbFile, ...fast, ensureOnline: false, launchDependencies: launchDeps(state),
  });
  assert.equal(result.connection, "offline");
  assert.equal(result.errorCode, "OFFLINE");
  assert.equal(state.launched, 0);
  assert.ok(!state.calls.some((args) => args[0] === "session"));
  assert.match(result.note ?? "", /--ensure-online no/);
});

test("未配置启动路径时给出可执行的下一步，不再只说先执行 ensure-online", async (t) => {
  const { home, dbFile } = await temporary(t);
  const result = await recheckAccount(home, runner({ browsers: [] }), account.alias, 45_000, { dbFile, ...fast });
  assert.equal(result.connection, "offline");
  assert.equal(result.errorCode, "OFFLINE");
  assert.match(result.note ?? "", /configure-launch/);
  assert.match(result.hint ?? "", /configure-launch/);
  assert.doesNotMatch(result.note ?? "", /先执行 ensure-online/);
});

test("自动拉起失败（内存不足）如实报告原因并给出建议", async (t) => {
  const { home, dbFile } = await launchFixture(t);
  const state: AutoState = { online: [], launched: 0, closed: 0, calls: [] };
  const result = await recheckAccount(home, autoRunner(state), account.alias, 45_000, {
    dbFile, ...fast, launchDependencies: launchDeps(state, { freeMemory: () => 100 }),
  });
  assert.equal(result.errorCode, "LOW_MEMORY");
  assert.equal(state.launched, 0);
  assert.match(result.note ?? "", /LOW_MEMORY/);
  assert.match(result.hint ?? "", /close-all/);
});

test("CLI：recheck 接受 --ensure-online no 与 --keep-open 并透传", async (t) => {
  const { home, dbFile } = await launchFixture(t);
  const state: AutoState = { online: [], launched: 0, closed: 0, calls: [] };
  const readOnly: string[] = [];
  assert.equal(await main(["accounts", "recheck", account.alias, "--ensure-online", "no", "--json"], {
    home, run: autoRunner(state), recheckDbFile: dbFile,
    launchDependencies: launchDeps(state), output: (line) => readOnly.push(line),
  }), 1);
  assert.equal(state.launched, 0);
  assert.match(JSON.parse(readOnly[0]).note, /--ensure-online no/);

  const kept: string[] = [];
  await main(["accounts", "recheck", account.alias, "--keep-open", "--json"], {
    home, run: autoRunner(state), recheckDbFile: dbFile,
    launchDependencies: launchDeps(state), output: (line) => kept.push(line),
  });
  assert.equal(JSON.parse(kept[0]).launched, true);
  assert.equal(state.closed, 0, "--keep-open 保留窗口");
});
