import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertSnapshot, listCheckins, listSnapshots } from "../src/db.ts";
import { snapshotAccount, snapshotAll } from "../src/snapshot.ts";
import { recheckAccount } from "../src/recheck.ts";
import { readConsoleState } from "../src/console.ts";
import { agentRouter } from "../src/sites/agentrouter.ts";
import { anyRouter } from "../src/sites/anyrouter.ts";
import { ZenxError } from "../src/core.ts";
import type { Browser, Runner } from "../src/core.ts";

const edge: Browser = {
  instance_id: "1234abcd", browser_name: "Edge", browser_version: "154.0",
  extension_version: "0.4.0", label: "Edge#1234", extension_protocol_version: "1.3", version_skew: false,
};

/** 两站都绑了身份的账号（实测形态：同 Profile、两个不同站点账号）。 */
const bothSites = {
  alias: "edge-6", instanceId: edge.instance_id, expectedIdentity: "github_206707",
  boundAt: "2026-09-13T16:54:35.648Z", anyrouterIdentity: "linuxdo_85789",
};
/** 只绑了 AgentRouter 的账号。 */
const agentOnly = {
  alias: "edge-1", instanceId: edge.instance_id, expectedIdentity: "github_236536",
  boundAt: "2026-09-13T09:32:45.124Z",
};

const AGENT_PAGE = "Agent Router 控制台 数据看板 当前余额 $1276.60 历史消耗 $500.00 G github_206707 chevron_down";
const ANY_PAGE = "Any Router 控制台 概览 历史使用情况 $1236.94 剩余额度 正常 $5121.77";

/** 按导航到的 URL 返回对应站点的页面正文——这是多站点能力的关键验证点。 */
function runner(options: { calls?: string[][]; pages?: Record<string, string>; browsers?: Browser[] } = {}): Runner {
  const pages = options.pages ?? {
    [agentRouter.consoleUrl]: AGENT_PAGE,
    [anyRouter.consoleUrl]: ANY_PAGE,
  };
  let current = "";
  return async (args) => {
    options.calls?.push(args);
    if (args[0] === "browsers") return { stdout: JSON.stringify(options.browsers ?? [edge]), exitCode: 0 };
    if (args[0] === "session" && args[1] === "start") return { stdout: JSON.stringify({ session_id: "abcd" }), exitCode: 0 };
    if (args[0] === "session" && args[1] === "stop") return { stdout: "", exitCode: 0 };
    if (args[0] === "navigate") { current = args[1]; return { stdout: "", exitCode: 0 }; }
    if (args[0] === "evaluate") {
      const value = current === anyRouter.consoleUrl && args[1]?.includes("localStorage")
        ? "linuxdo_85789" : pages[current] ?? "";
      return { stdout: JSON.stringify({ ok: true, tab_id: 7, value }), exitCode: 0 };
    }
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };
}

async function temporary(t: { after: (fn: () => Promise<void>) => void }, accounts: unknown[]) {
  const home = await mkdtemp(join(tmpdir(), "zenx-multisite-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "accounts.json"), JSON.stringify({ version: 1, accounts }));
  return { home, dbFile: join(home, "checkin.db") };
}

const fast = { sleep: async () => {} };
const budget = () => 45_000;

// ---------------------------------------------------------------------------
// console.ts：同一个读取器，按 site 参数读不同站点
// ---------------------------------------------------------------------------

test("readConsoleState 默认读 AgentRouter", async () => {
  const calls: string[][] = [];
  const state = await readConsoleState(runner({ calls }), edge.instance_id, "github_206707", budget, fast.sleep);
  assert.equal(state.balance, 1276.6);
  assert.equal(state.identityMatch, true);
  assert.ok(calls.some((c) => c[0] === "navigate" && c[1] === agentRouter.consoleUrl));
});

test("readConsoleState 消耗栏占位 $0 且余额缺失时，totalSpent 按缺失处理", async () => {
  // 页面未渲染完整：余额读不到、消耗栏是占位 $0（2026-12-04 edge-5 实测形态，
  // 该行快照让 12-06 报表凭空多出 $2351.51 当日消耗）。
  const pages = { [agentRouter.consoleUrl]: "Agent Router 控制台 数据看板 历史消耗 $0 G github_206707 chevron_down" };
  const state = await readConsoleState(runner({ pages }), edge.instance_id, "github_206707", budget, fast.sleep);
  assert.equal(state.balance, null);
  assert.equal(state.totalSpent, null, "余额与消耗同卡片，余额缺失时消耗 0 只能是占位值");
});

test("readConsoleState 历史消耗 $0 伴随可读余额时保留真值 0（新号未消费）", async () => {
  const pages = { [agentRouter.consoleUrl]: "Agent Router 控制台 当前余额 $1175.00 历史消耗 $0 G github_206707 chevron_down" };
  const state = await readConsoleState(runner({ pages }), edge.instance_id, "github_206707", budget, fast.sleep);
  assert.equal(state.balance, 1175);
  assert.equal(state.totalSpent, 0, "有余额没消耗才是真的没花过钱");
});

test("readConsoleState 传入 anyRouter 就读 AnyRouter，且身份按该站点判定", async () => {
  const calls: string[][] = [];
  const state = await readConsoleState(runner({ calls }), edge.instance_id, "linuxdo_85789", budget, fast.sleep, anyRouter);
  assert.equal(state.balance, 5121.77);
  assert.equal(state.totalSpent, 1236.94);
  assert.equal(state.identityMatch, true);
  assert.equal(state.login, "logged_in");
  assert.ok(calls.some((c) => c[0] === "navigate" && c[1] === anyRouter.consoleUrl));
  // 截断长度按站点取：AnyRouter 需要 6000，4000 会把余额截掉
  assert.ok(calls.some((c) => c[0] === "evaluate" && c[1].includes("6000")));
  assert.ok(!calls.some((c) => c[0] === "click" || c[1] === anyRouter.checkinUrl));
});

test("AnyRouter 的 AgentRouter 身份不会误判通过", async () => {
  // 拿 AgentRouter 的身份去读 AnyRouter 页面，必须判定为不匹配
  const state = await readConsoleState(runner(), edge.instance_id, "github_206707", budget, fast.sleep, anyRouter);
  assert.equal(state.identityMatch, false);
});

test("AnyRouter 识别资料页已签到，不把每日一次说明当成功", () => {
  assert.equal(anyRouter.classify.alreadyCheckedIn(ANY_PAGE), false);
  assert.equal(anyRouter.classify.alreadyCheckedIn("今日已签到"), true);
  assert.equal(anyRouter.classify.alreadyCheckedIn("每日签到\n已签到\n每日仅可签到一次，请勿重复签到"), true);
  assert.equal(anyRouter.classify.alreadyCheckedIn('@e29 button "已签到" [disabled]'), true);
  assert.equal(anyRouter.classify.alreadyCheckedIn("每日签到可获得随机额度奖励；每天仅一次"), false);
});

test("AnyRouter 登出态判定：问候语消失且出现登录入口", () => {
  assert.equal(anyRouter.classify.loggedOut("Any Router 登 录 注册 使用 GitHub 继续"), true);
  assert.equal(anyRouter.classify.loggedOut("Continue with LinuxDO Sign in"), true);
  // 新版控制台即使带导航也不算登出。
  assert.equal(anyRouter.classify.loggedOut(ANY_PAGE), false);
});

// ---------------------------------------------------------------------------
// snapshot：按站点各采一次
// ---------------------------------------------------------------------------

test("snapshot 对两站各采一条，账本 alias 带站点后缀", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  const results = await snapshotAccount(home, runner(), "edge-6", 45_000, { dbFile, ...fast });
  assert.equal(results.length, 2);

  const agent = results.find((r) => r.site === "agentrouter");
  const any = results.find((r) => r.site === "anyrouter");
  assert.equal(agent?.balance, 1276.6);
  assert.equal(agent?.identity, "github_206707");
  assert.equal(any?.balance, 5121.77);
  assert.equal(any?.identity, "linuxdo_85789");
  assert.equal(any?.totalSpent, 1236.94);

  // 账本里是两条独立记录，AnyRouter 带后缀
  assert.equal(listSnapshots({ alias: "edge-6" }, dbFile).length, 1);
  assert.equal(listSnapshots({ alias: "edge-6@anyrouter" }, dbFile).length, 1);
  assert.equal(listSnapshots({ alias: "edge-6@anyrouter" }, dbFile)[0].balance, 5121.77);
});

test("snapshot 只采绑过身份的站点", async (t) => {
  const { home, dbFile } = await temporary(t, [agentOnly]);
  const results = await snapshotAccount(home, runner(), "edge-1", 45_000, { dbFile, ...fast });
  assert.equal(results.length, 1, "没绑 AnyRouter，就不该去读它");
  assert.equal(results[0].site, "agentrouter");
  assert.equal(listSnapshots({ alias: "edge-1@anyrouter" }, dbFile).length, 0);
});

test("snapshot --site 只采指定站点", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  const results = await snapshotAccount(home, runner(), "edge-6", 45_000, { dbFile, siteId: "anyrouter", ...fast });
  assert.equal(results.length, 1);
  assert.equal(results[0].site, "anyrouter");
  assert.equal(listSnapshots({ alias: "edge-6" }, dbFile).length, 0, "没要求采 AgentRouter 就不该写它");
});

test("snapshot 离线时两站各留一条失败记录，不开窗口", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  const calls: string[][] = [];
  const results = await snapshotAccount(home, runner({ browsers: [], calls }), "edge-6", 45_000, { dbFile, ...fast });
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.errorCode === "OFFLINE"));
  assert.ok(!calls.some((c) => c[0] === "session"), "离线不该启动隔离窗口");
});

test("snapshotAll 把两站结果都计入总数", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  const report = await snapshotAll(home, runner(), 45_000, { dbFile, ...fast });
  assert.equal(report.total, 2, "一个账号两个站点 = 两条观测点");
  assert.equal(report.saved, 2);
  assert.equal(report.ok, true);
});

// ---------------------------------------------------------------------------
// recheck：支持按站点复查
// ---------------------------------------------------------------------------

test("recheck --site anyrouter 读 AnyRouter 并用该站点身份", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  const calls: string[][] = [];
  const result = await recheckAccount(home, runner({ calls }), "edge-6", 45_000, {
    dbFile, siteId: "anyrouter", ...fast,
  });
  assert.equal(result.site, "anyrouter");
  assert.equal(result.identity, "linuxdo_85789");
  assert.equal(result.identityMatch, true);
  assert.equal(result.balance, 5121.77);
  assert.ok(calls.some((c) => c[0] === "navigate" && c[1] === anyRouter.consoleUrl));
});

test("recheck 默认仍是 AgentRouter（既有行为不变）", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  const result = await recheckAccount(home, runner(), "edge-6", 45_000, { dbFile, ...fast });
  assert.equal(result.site, "agentrouter");
  assert.equal(result.identity, "github_206707");
  assert.equal(result.balance, 1276.6);
});

test("recheck 未绑定该站点身份时报 SITE_NOT_BOUND", async (t) => {
  const { home, dbFile } = await temporary(t, [agentOnly]);
  await assert.rejects(
    recheckAccount(home, runner(), "edge-1", 45_000, { dbFile, siteId: "anyrouter", ...fast }),
    (error: unknown) => error instanceof ZenxError && error.code === "SITE_NOT_BOUND",
  );
});

test("recheck 未知站点 id 报 UNKNOWN_SITE", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  await assert.rejects(
    recheckAccount(home, runner(), "edge-6", 45_000, { dbFile, siteId: "nosuchsite", ...fast }),
    (error: unknown) => error instanceof ZenxError && error.code === "UNKNOWN_SITE",
  );
});

test("recheck 确认小额随机奖励，即使余额被消耗盖住且没有已签到提示", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  const now = new Date();
  insertSnapshot({ time: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).toISOString(),
    alias: "edge-6@anyrouter", instanceId: edge.instance_id, identity: bothSites.anyrouterIdentity,
    balance: 100, totalSpent: 20, ok: true, errorCode: null }, dbFile);
  const calls: string[][] = [];
  const pages = { [anyRouter.consoleUrl]: "Any Router 控制台 当前余额 $80.00 历史消耗 $47.25" };
  const result = await recheckAccount(home, runner({ calls, pages }), "edge-6", 45_000, { dbFile, siteId: "anyrouter", ...fast });
  assert.equal(result.balanceDelta, -20);
  assert.equal(result.spentDelta, 27.25);
  assert.equal(result.creditDelta, 7.25);
  assert.equal(result.verdict, "credited");
  assert.equal(result.siteCheckedIn, false);
  assert.ok(listCheckins({ alias: "edge-6@anyrouter" }, dbFile).some((row) => row.credited));
  assert.ok(!calls.some((args) => args[0] === "click" || args[1] === anyRouter.checkinUrl), "复查仍只读概览，不触发签到");
});

test("AnyRouter 复查不把陈旧余额的多日增长补记为今日到账", async (t) => {
  const { home, dbFile } = await temporary(t, [bothSites]);
  insertSnapshot({ time: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    alias: "edge-6@anyrouter", instanceId: edge.instance_id, identity: bothSites.anyrouterIdentity,
    balance: 5000, totalSpent: 1200, ok: true, errorCode: null }, dbFile);
  const result = await recheckAccount(home, runner(), "edge-6", 45_000, { dbFile, siteId: "anyrouter", ...fast });
  assert.equal(result.creditDelta, 121.77);
  assert.equal(result.verdict, "not_credited");
  assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile).length, 0);
});
