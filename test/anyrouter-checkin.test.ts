import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { anyRouter } from "../src/sites/anyrouter.ts";
import { anyrouterCheckin, anyRouterDomClickScript, findAnyRouterCheckinButton } from "../src/anyrouter-checkin.ts";
import { insertCheckin, insertSnapshot, listCheckins, listSnapshots } from "../src/db.ts";
import { ZenxError } from "../src/core.ts";
import type { Browser, Runner } from "../src/core.ts";

/** 按错误码断言：ZenxError 的 message 是中文说明，错误码在 code 上。 */
async function rejectsWithCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof ZenxError && error.code === code,
  );
}

const edge: Browser = {
  instance_id: "a03f225b", browser_name: "Edge", browser_version: "154.0.0.0",
  extension_version: "0.4.0", label: "Edge#a03f", extension_protocol_version: "1.3", version_skew: false,
};

const account = {
  alias: "edge-6",
  instanceId: edge.instance_id,
  expectedIdentity: "github_206707",
  boundAt: "2026-09-13T16:54:35.648Z",
  anyrouterIdentity: "linuxdo_85789",
};

// 2026-11-30 实测新版概览正文（节选）：折叠菜单不包含用户名。
const CONSOLE_LOGGED_IN = `Any Router
主页
控制台
概览
数据看板
API 密钥
钱包
个人资料
用量概览
历史使用情况
$1236.94
总消耗 (USD)
剩余额度
正常
$5121.77
近 24 小时消耗
$0`;

const PROFILE_LOGGED_IN = `Any Router
控制台
个人资料
linuxdo_85789
当前余额
$5,121.77
剩余配额
总用量
$1,236.94
总消耗额度
每日签到
立即签到
每日签到可获得随机额度奖励
每日仅可签到一次，请勿重复签到`;
const READY_OBSERVATION = '@vom 1\nL1 page\n  @e31 button "每日签到 每日签到可获得随机额度奖励"\n  @e32 button "立即签到"';
const CHECKED_OBSERVATION = '@vom 1\nL1 page\n  @e28 button "每日签到 已签到 每日签到可获得随机额度奖励"\n  @e29 button "已签到" [disabled]';

type ScriptOptions = {
  text?: string;
  browsers?: Browser[];
  calls?: string[][];
  navigateExitCode?: number;
  startExitCode?: number;
  stopExitCode?: number;
  evaluateStdout?: string;
  evaluateExitCode?: number;
  pageIdentity?: string | null;
  afterIdentity?: string | null;
  observation?: string;
  afterObservation?: string;
  beforeText?: string;
  afterText?: string;
  clickExitCode?: number;
  visible?: boolean;
  domClicked?: boolean;
  creditedBySite?: boolean;
  reward?: number;
};

function runner(options: ScriptOptions = {}): Runner {
  let clicked = false;
  let navigations = 0;
  return async (args) => {
    options.calls?.push(args);
    if (args[0] === "browsers") return { stdout: JSON.stringify(options.browsers ?? [edge]), exitCode: 0 };
    if (args[0] === "session" && args[1] === "start") {
      return { stdout: JSON.stringify({ session_id: "abcd" }), exitCode: options.startExitCode ?? 0 };
    }
    if (args[0] === "session" && args[1] === "stop") return { stdout: "", exitCode: options.stopExitCode ?? 0 };
    if (args[0] === "navigate") {
      navigations++;
      return { stdout: "reached=load", exitCode: options.navigateExitCode ?? 0 };
    }
    if (args[0] === "observe") return {
      stdout: clicked
        ? options.afterObservation ?? (options.creditedBySite === false ? READY_OBSERVATION : `${CHECKED_OBSERVATION}\n  StaticText "签到成功！获得 $${options.reward ?? 25}"`)
        : options.observation ?? READY_OBSERVATION,
      exitCode: 0,
    };
    if (args[0] === "click") {
      clicked = true;
      return { stdout: "click ok", exitCode: options.clickExitCode ?? 0 };
    }
    if (args[0] === "evaluate") {
      let value: unknown;
      if (args[1]?.includes("visibilityState")) value = { visible: options.visible ?? true };
      else if (args[1]?.includes("button.click()")) {
        clicked = options.domClicked ?? true;
        value = { clicked };
      } else if (args[1] === anyRouter.readCheckinIdentityScript()) {
        const identity = clicked && options.afterIdentity !== undefined ? options.afterIdentity : options.pageIdentity;
        value = identity === null ? "" : identity ?? account.anyrouterIdentity;
      } else {
        value = clicked && navigations > 1
          ? options.afterText ?? options.text ?? PROFILE_LOGGED_IN
          : options.beforeText ?? options.text ?? PROFILE_LOGGED_IN;
      }
      return {
        stdout: options.evaluateStdout ?? JSON.stringify({ ok: true, tab_id: 7, value }),
        exitCode: options.evaluateExitCode ?? 0,
      };
    }
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };
}

async function temporary(t: { after: (fn: () => Promise<void>) => void }, accounts: unknown[] = [account]) {
  const home = await mkdtemp(join(tmpdir(), "zenx-anyrouter-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "accounts.json"), JSON.stringify({ version: 1, accounts }));
  return { home, dbFile: join(home, "checkin.db") };
}

/** 跳过真实等待：PAGE_SETTLE_MS 是 3 秒，测试里不能真等。 */
const noSleep = () => Promise.resolve();

// ---------------------------------------------------------------------------
// 站点适配器
// ---------------------------------------------------------------------------

test("balance 读取当前余额", () => {
  assert.equal(anyRouter.parse.balance(CONSOLE_LOGGED_IN), 5121.77);
  assert.equal(anyRouter.parse.balance("没有余额信息"), null);
});

test("totalSpent 读取历史消耗及资料页总用量", () => {
  assert.equal(anyRouter.parse.totalSpent(CONSOLE_LOGGED_IN), 1236.94);
  assert.equal(anyRouter.parse.balance(PROFILE_LOGGED_IN), 5121.77);
  assert.equal(anyRouter.parse.totalSpent(PROFILE_LOGGED_IN), 1236.94);
  assert.equal(anyRouter.parse.totalSpent("总用量\n$1,552.81\n总消耗额度"), 1552.81);
  assert.equal(anyRouter.parse.totalSpent("Total usage $1,552.81"), 1552.81);
  assert.equal(anyRouter.parse.totalSpent("没有消耗信息"), null);
});

test("解析签到成功的实际奖励，不把累计获得当作本次奖励", () => {
  assert.equal(anyRouter.parse.checkinReward('StaticText "签到成功！获得 $7.25"'), 7.25);
  assert.equal(anyRouter.parse.checkinReward("Check-in successful! Received $3.50"), 3.5);
  assert.equal(anyRouter.parse.checkinReward("本月获得 $25 累计获得 $125"), null);
  assert.equal(anyRouter.classify.checkinSucceeded("每日签到可获得随机额度奖励"), false);
});

test("资料页公开用户名读取限定本站 /profile，缺失不猜测", () => {
  const script = anyRouter.readCheckinIdentityScript();
  const location = { origin: anyRouter.origin, pathname: "/profile" };
  assert.equal(runInNewContext(script, { location, document: { querySelector: () => ({ textContent: " linuxdo_85789 " }) } }), account.anyrouterIdentity);
  assert.equal(runInNewContext(script, { location, document: { querySelector: () => null } }), "");
  assert.equal(runInNewContext(script, { location: { ...location, pathname: "/login" } }), "");
  assert.equal(runInNewContext(script, { location: { ...location, origin: "https://example.com" } }), "");
  assert.doesNotMatch(script, /localStorage|sessionStorage|cookie|token/);
});

test("签到按钮按完整标签匹配，忽略标题、禁用和多个按钮不乱选", () => {
  assert.deepEqual(findAnyRouterCheckinButton(READY_OBSERVATION), { ref: "@e32", label: "立即签到", disabled: false });
  assert.equal(findAnyRouterCheckinButton(CHECKED_OBSERVATION), null);
  assert.equal(findAnyRouterCheckinButton('@e31 button "每日签到 每日签到可获得随机额度奖励"'), null);
  assert.equal(findAnyRouterCheckinButton('@e1 link "立即签到"'), null);
  assert.deepEqual(findAnyRouterCheckinButton('@e32 button "立即签到" [disabled]'), { ref: "@e32", label: "立即签到", disabled: true });
  assert.throws(() => findAnyRouterCheckinButton(`${READY_OBSERVATION}\n@e33 button "签到"`), (error: unknown) => error instanceof ZenxError && error.code === "ANYROUTER_CHECKIN_BUTTON_AMBIGUOUS");
});

test("隐藏窗口 DOM 通道只点击一个可用按钮一次", () => {
  let clicks = 0;
  const button = (label: string, disabled = false, hidden = false) => ({
    textContent: label, disabled, hidden,
    getAttribute: () => null,
    getClientRects: () => hidden ? [] : [{}],
    click: () => { clicks++; },
  });
  const run = (nodes: ReturnType<typeof button>[], pathname = "/profile") => runInNewContext(anyRouterDomClickScript("立即签到"), {
    location: { origin: anyRouter.origin, pathname },
    document: { querySelectorAll: () => nodes },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  });
  assert.equal(run([button("每日签到 每日签到可获得随机额度奖励"), button("立即签到"), button("立即签到", false, true)]).clicked, true);
  assert.equal(clicks, 1);
  assert.equal(run([button("立即签到", true)]).clicked, false);
  assert.equal(run([button("立即签到"), button("立即签到")]).clicked, false);
  assert.equal(run([button("立即签到")], "/login").clicked, false);
  assert.equal(clicks, 1);
});

test("identity 旧问候语兼容；新版身份读取脚本不访问令牌", () => {
  assert.equal(anyRouter.classify.identity("早上好，linuxdo_111 控制台"), "linuxdo_111");
  assert.equal(anyRouter.classify.identity(CONSOLE_LOGGED_IN), null);
  assert.match(anyRouter.readIdentityScript(), /localStorage\.getItem\("user"\)/);
  assert.match(anyRouter.readIdentityScript(), /user\.username/);
  assert.doesNotMatch(anyRouter.readIdentityScript(), /access_token/);
});

test("loggedIn 认控制台与问候语", () => {
  assert.equal(anyRouter.classify.loggedIn(CONSOLE_LOGGED_IN), true);
  assert.equal(anyRouter.classify.loggedIn("Any Router Console Dashboard"), true);
  assert.equal(anyRouter.classify.loggedIn("登录 注册"), false);
});

test("适配器元数据", () => {
  assert.equal(anyRouter.domain, "anyrouter.top");
  assert.equal(anyRouter.consoleUrl, "https://anyrouter.top/dashboard/overview");
  assert.equal(anyRouter.checkinUrl, "https://anyrouter.top/profile");
});

// ---------------------------------------------------------------------------
// 签到流程
// ---------------------------------------------------------------------------

test("签到成功：资料页核对身份、只点击一次并重新读余额", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  const result = await anyrouterCheckin(home, runner({ calls }), "edge-6", 60_000, {
    sleep: noSleep, dbFile,
  });
  assert.equal(result.ok, true);
  assert.equal(result.alias, "edge-6");
  assert.equal(result.identity, "linuxdo_85789");
  assert.equal(result.balanceAfter, 5121.77);
  assert.equal(result.checkinCredited, true, "首次没有基线也能通过站点成功状态确认");
  assert.equal(result.siteCheckedIn, true);
  assert.equal(result.checkinReward, 25);
  assert.equal(result.balanceBefore, null);
  assert.equal(result.creditDelta, null, "不把奖励金额伪造成余额增量");
  assert.equal(result.snapshot?.status, "saved");
  assert.deepEqual(calls.filter((c) => c[0] === "navigate").map((c) => c[1]), [anyRouter.checkinUrl, anyRouter.checkinUrl]);
  assert.equal(calls.filter((c) => c[0] === "click").length, 1);
  const checkin = listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0];
  const snapshot = listSnapshots({ alias: "edge-6@anyrouter" }, dbFile)[0];
  assert.equal(checkin.time, snapshot.time);
  assert.equal(checkin.credited, true);
  assert.ok(calls.some((c) => c[0] === "session" && c[1] === "stop"));
});

test("账本记在 <别名>@anyrouter 下，与 AgentRouter 分开", async (t) => {
  const { home, dbFile } = await temporary(t);
  await anyrouterCheckin(home, runner(), "edge-6", 60_000, { sleep: noSleep, dbFile });
  const rows = listCheckins({ alias: "edge-6@anyrouter" }, dbFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].identity, "linuxdo_85789");
  assert.equal(rows[0].balanceAfter, 5121.77);
  // AgentRouter 的记录不受影响
  assert.equal(listCheckins({ alias: "edge-6" }, dbFile).length, 0);
});

test("身份不符立即停止，不点击或写成功快照", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  await rejectsWithCode(
    anyrouterCheckin(home, runner({ calls, pageIdentity: "linuxdo_99999" }), "edge-6", 60_000, { sleep: noSleep, dbFile }),
    "IDENTITY_MISMATCH",
  );
  const rows = listCheckins({ alias: "edge-6@anyrouter" }, dbFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].errorCode, "IDENTITY_MISMATCH");
  assert.ok(!calls.some((args) => args[0] === "click"));
  assert.equal(listSnapshots({ alias: "edge-6@anyrouter" }, dbFile).length, 0);
});

test("签到从资料页公开用户名核对，不访问账号存储", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  const result = await anyrouterCheckin(home, runner({ calls }), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.ok, true);
  assert.ok(calls.some((args) => args[0] === "evaluate" && args[1] === anyRouter.readCheckinIdentityScript()));
  assert.ok(!calls.some((args) => args[0] === "evaluate" && /localStorage|sessionStorage|cookie|access_token/.test(args[1])));
  const click = calls.findIndex((args) => args[0] === "click");
  const identity = calls.findIndex((args) => args[1] === anyRouter.readCheckinIdentityScript());
  assert.ok(identity >= 0 && identity < click);
});

test("按钮点击后成功提示使用新余额快照，不保留点击前的旧读数", async (t) => {
  const { home, dbFile } = await temporary(t);
  const beforeText = PROFILE_LOGGED_IN.replace("5,121.77", "5,096.77");
  const result = await anyrouterCheckin(home, runner({ beforeText, afterText: PROFILE_LOGGED_IN }), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.balanceAfter, 5121.77);
  const snapshot = listSnapshots({ alias: "edge-6@anyrouter" }, dbFile)[0];
  assert.equal(snapshot.balance, 5121.77);
  assert.equal(snapshot.totalSpent, 1236.94);
});

test("点击后通知消失时通过只读重载获取持久已签到状态", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  const afterText = PROFILE_LOGGED_IN.replace("立即签到", "已签到");
  const result = await anyrouterCheckin(home, runner({ calls, creditedBySite: false, afterText }), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.ok, true);
  assert.equal(result.siteCheckedIn, true);
  assert.equal(result.checkinReward, null);
  assert.equal(calls.filter((args) => args[0] === "click").length, 1);
  assert.equal(calls.filter((args) => args[0] === "navigate").length, 2);
});

for (const force of [false, true]) {
  test(`页面已签到不再点击且补记账本：force=${force}`, async (t) => {
    const { home, dbFile } = await temporary(t);
    const calls: string[][] = [];
    const result = await anyrouterCheckin(home, runner({ calls, observation: CHECKED_OBSERVATION }), "edge-6", 60_000, { sleep: noSleep, dbFile, force });
    assert.equal(result.ok, true);
    assert.equal(result.checkinCredited, true);
    assert.equal(result.skipped, "already_checked_in");
    assert.equal(result.checkinReward, null);
    assert.ok(!calls.some((args) => args[0] === "click" || args[1]?.includes("button.click()")));
    assert.equal(calls.filter((args) => args[0] === "navigate").length, 1);
    assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0].credited, true);
    assert.equal(result.snapshot?.status, "saved");
  });
}

for (const scenario of [
  { name: "missing", observation: '@vom 1\n  @e31 button "每日签到 每日签到可获得随机额度奖励"', code: "ANYROUTER_CHECKIN_BUTTON_NOT_FOUND" },
  { name: "disabled", observation: '@vom 1\n  @e32 button "立即签到" [disabled]', code: "ANYROUTER_CHECKIN_BUTTON_DISABLED" },
  { name: "ambiguous", observation: `${READY_OBSERVATION}\n  @e33 button "签到"`, code: "ANYROUTER_CHECKIN_BUTTON_AMBIGUOUS" },
  { name: "invalid-observation", observation: "error: observation failed", code: "SESSION_OBSERVE_FAILED" },
]) {
  test(`签到按钮异常不点击且回收会话：${scenario.name}`, async (t) => {
    const { home, dbFile } = await temporary(t);
    const calls: string[][] = [];
    await rejectsWithCode(anyrouterCheckin(home, runner({ calls, observation: scenario.observation }), "edge-6", 60_000, { sleep: noSleep, dbFile }), scenario.code);
    assert.ok(!calls.some((args) => args[0] === "click"));
    assert.ok(calls.some((args) => args[0] === "session" && args[1] === "stop"));
    assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0].ok, false);
    assert.equal(listSnapshots({ alias: "edge-6@anyrouter" }, dbFile).length, 0);
  });
}

for (const scenario of [
  { name: "visible", options: { clickExitCode: 4 } },
  { name: "hidden", options: { visible: false, domClicked: false } },
]) {
  test(`点击失败不重试：${scenario.name}`, async (t) => {
    const { home, dbFile } = await temporary(t);
    const calls: string[][] = [];
    await rejectsWithCode(anyrouterCheckin(home, runner({ calls, ...scenario.options }), "edge-6", 60_000, { sleep: noSleep, dbFile }), "ANYROUTER_CHECKIN_CLICK_FAILED");
    assert.equal(calls.filter((args) => args[0] === "click" || args[1]?.includes("button.click()")).length, 1);
    assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0].ok, false);
    assert.ok(calls.some((args) => args[0] === "session" && args[1] === "stop"));
  });
}

test("隐藏窗口通过 DOM 单次签到并确认站点成功", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  const result = await anyrouterCheckin(home, runner({ calls, visible: false, reward: 7.25 }), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.ok, true);
  assert.equal(result.checkinReward, 7.25);
  assert.ok(!calls.some((args) => args[0] === "click"));
  assert.equal(calls.filter((args) => args[1]?.includes("button.click()")).length, 1);
});

test("无成功提示、无已签到状态且缺基线时明确失败，不以 click ok 充当签到", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  const result = await anyrouterCheckin(home, runner({ calls, creditedBySite: false }), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.ok, false);
  assert.equal(result.checkinCredited, false);
  assert.equal(result.code, "ANYROUTER_CHECKIN_UNCONFIRMED");
  assert.equal(calls.filter((args) => args[0] === "click").length, 1);
  assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0].credited, false);
  assert.equal(result.snapshot?.status, "saved", "失败但身份已确认的读数仍保存，避免基线断档");
});

for (const text of [
  PROFILE_LOGGED_IN.replace("$5,121.77", "$0"),
  PROFILE_LOGGED_IN.replace("总用量\n$1,236.94", "总用量"),
]) {
  test(`不完整读数不得冒充有效快照：${text.includes("$0") ? "zero-balance" : "missing-spent"}`, async (t) => {
    const { home, dbFile } = await temporary(t);
    const result = await anyrouterCheckin(home, runner({ text }), "edge-6", 60_000, { sleep: noSleep, dbFile });
    assert.equal(result.ok, true, "站点成功状态与快照完整性独立");
    assert.equal(result.snapshot?.status, "incomplete");
    const snapshot = listSnapshots({ alias: "edge-6@anyrouter" }, dbFile)[0];
    assert.equal(snapshot.ok, false);
    assert.equal(snapshot.errorCode, "SNAPSHOT_INCOMPLETE");
  });
}

test("成功后身份变化也不写成功快照或到账记录", async (t) => {
  const { home, dbFile } = await temporary(t);
  await rejectsWithCode(anyrouterCheckin(home, runner({ afterIdentity: "linuxdo_99999" }), "edge-6", 60_000, { sleep: noSleep, dbFile }), "IDENTITY_MISMATCH");
  assert.equal(listSnapshots({ alias: "edge-6@anyrouter" }, dbFile).length, 0);
  assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0].ok, false);
});

for (const options of [{ evaluateStdout: '{"ok":false,"error":"failed"}' }, { evaluateExitCode: 3 }]) {
  test("页面求值失败不得继续点击", async (t) => {
    const { home, dbFile } = await temporary(t);
    const calls: string[][] = [];
    await rejectsWithCode(anyrouterCheckin(home, runner({ calls, ...options }), "edge-6", 60_000, { sleep: noSleep, dbFile }), "EVAL_FAILED");
    assert.ok(!calls.some((args) => args[0] === "click"));
  });
}

test("页面账号资料缺失仍拒绝签到，不凭正文猜身份", async (t) => {
  const { home, dbFile } = await temporary(t);
  await rejectsWithCode(
    anyrouterCheckin(home, runner({ pageIdentity: null }), "edge-6", 60_000, { sleep: noSleep, dbFile }),
    "IDENTITY_MISMATCH",
  );
});

test("新版登录页明确报 LOGGED_OUT，不误报身份不符", async (t) => {
  const { home, dbFile } = await temporary(t);
  const text = "Any Router 登录 没有账号？ 注册 用户名或电子邮件 密码 忘记密码？";
  await rejectsWithCode(
    anyrouterCheckin(home, runner({ text, pageIdentity: null }), "edge-6", 60_000, { sleep: noSleep, dbFile }),
    "LOGGED_OUT",
  );
});

test("未绑定 AnyRouter 身份时报错", async (t) => {
  const noIdentity = { ...account };
  delete (noIdentity as { anyrouterIdentity?: string }).anyrouterIdentity;
  const { home, dbFile } = await temporary(t, [noIdentity]);
  await rejectsWithCode(
    anyrouterCheckin(home, runner(), "edge-6", 60_000, { sleep: noSleep, dbFile }),
    "ANYROUTER_NOT_BOUND",
  );
});

test("离线时直接返回，不启动 session", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  const result = await anyrouterCheckin(home, runner({ browsers: [], calls }), "edge-6", 60_000, {
    sleep: noSleep, dbFile,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "OFFLINE");
  assert.ok(!calls.some((c) => c[0] === "session"));
});

test("当天已到账则跳过，不重复签到", async (t) => {
  const { home, dbFile } = await temporary(t);
  const { start } = (() => {
    const now = new Date();
    return { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString() };
  })();
  insertCheckin({
    time: new Date(Date.parse(start) + 60_000).toISOString(),
    alias: "edge-6@anyrouter",
    instanceId: edge.instance_id,
    identity: "linuxdo_85789",
    ok: true, balanceBefore: 5096.77, balanceAfter: 5121.77, credited: true, errorCode: null,
  }, dbFile);
  const calls: string[][] = [];
  const result = await anyrouterCheckin(home, runner({ calls }), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.ok, true);
  assert.equal(result.skipped, "already_credited_today");
  assert.ok(!calls.some((c) => c[0] === "session"));
});

test("有基线且余额增长达到额度时确认到账", async (t) => {
  const { home, dbFile } = await temporary(t);
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).toISOString();
  insertCheckin({
    time: yesterday,
    alias: "edge-6@anyrouter",
    instanceId: edge.instance_id,
    identity: "linuxdo_85789",
    ok: true, balanceBefore: null, balanceAfter: 5096.77, credited: false, errorCode: null,
  }, dbFile);
  const result = await anyrouterCheckin(home, runner(), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.balanceBefore, 5096.77);
  assert.equal(result.balanceAfter, 5121.77);
  assert.equal(result.checkinCredited, true);
});

for (const scenario of [
  { name: "净余额下降但加回消耗到账25", spent: 1366.55, credit: 25, credited: true },
  { name: "随机奖励小于25且余额下降仍确认到账", spent: 1348.8, credit: 7.25, credited: true },
  { name: "只有消耗没有发放", spent: 1341.55, credit: 0, credited: false },
  { name: "累计消耗回退不产生假到账", spent: 1200, credit: -72.25, credited: false },
]) {
  test(`AnyRouter 配对基线：${scenario.name}`, async (t) => {
    const { home, dbFile } = await temporary(t);
    const now = new Date();
    const time = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).toISOString();
    insertSnapshot({ time, alias: "edge-6@anyrouter", instanceId: edge.instance_id,
      identity: account.anyrouterIdentity, balance: 5114.41, totalSpent: 1269.3, ok: true, errorCode: null }, dbFile);
    const text = CONSOLE_LOGGED_IN.replace("5121.77", "5042.16").replace("1236.94", String(scenario.spent));
    const result = await anyrouterCheckin(home, runner({ text, creditedBySite: false }), "edge-6", 60_000, { sleep: noSleep, dbFile });
    assert.equal(result.balanceBefore, 5114.41);
    assert.equal(result.balanceAfter, 5042.16);
    assert.equal(result.creditDelta, scenario.credit);
    assert.equal(result.checkinCredited, scenario.credited);
    assert.equal(result.ok, scenario.credited);
    const checkin = listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0];
    const snapshot = listSnapshots({ alias: "edge-6@anyrouter" }, dbFile)[0];
    assert.equal(checkin.time, snapshot.time, "同次观测的签到和快照必须共用时间戳，供次日配对");
  });
}

for (const kind of ["stale", "newer-checkin", "missing-spent"] as const) {
  test(`AnyRouter 不用不可靠消耗基线制造到账：${kind}`, async (t) => {
    const { home, dbFile } = await temporary(t);
    const now = new Date();
    const time = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (kind === "stale" ? 4 : 1), 12).toISOString();
    insertSnapshot({ time, alias: "edge-6@anyrouter", instanceId: edge.instance_id,
      identity: account.anyrouterIdentity, balance: 5114.41, totalSpent: 1269.3, ok: true, errorCode: null }, dbFile);
    if (kind === "newer-checkin") insertCheckin({ time: new Date(Date.parse(time) + 1000).toISOString(),
      alias: "edge-6@anyrouter", instanceId: edge.instance_id, identity: account.anyrouterIdentity,
      ok: true, balanceBefore: null, balanceAfter: 5114.41, credited: false, errorCode: null }, dbFile);
    const text = CONSOLE_LOGGED_IN.replace("5121.77", "5042.16").replace("1236.94", "1366.55");
    const result = await anyrouterCheckin(home, runner({ creditedBySite: false,
      text: kind === "missing-spent" ? text.replace(/历史使用情况\s*\$[\d,]+(?:\.\d+)?/, "历史使用情况") : text }),
      "edge-6", 60_000, { sleep: noSleep, dbFile });
    assert.equal(result.spentDelta, null);
    assert.equal(result.creditDelta, -72.25);
    assert.equal(result.checkinCredited, false);
  });
}

test("AnyRouter 陈旧余额即使净增也不能代替今日签到状态", async (t) => {
  const { home, dbFile } = await temporary(t);
  insertSnapshot({ time: new Date(Date.now() - 5 * 86_400_000).toISOString(),
    alias: "edge-6@anyrouter", instanceId: edge.instance_id, identity: account.anyrouterIdentity,
    balance: 5000, totalSpent: 1200, ok: true, errorCode: null }, dbFile);
  const result = await anyrouterCheckin(home, runner({ creditedBySite: false }), "edge-6", 60_000, { sleep: noSleep, dbFile });
  assert.equal(result.creditDelta, 121.77, "历史余额差保留作诊断");
  assert.equal(result.ok, false);
  assert.equal(result.checkinCredited, false);
  assert.equal(result.code, "ANYROUTER_CHECKIN_UNCONFIRMED");
});

test("AnyRouter 首次建立基线后次日消费抵扣仍能确认到账", async (t) => {
  const { home, dbFile } = await temporary(t);
  const at = new Date(2026, 9, 4, 12);
  const firstText = CONSOLE_LOGGED_IN.replace("5121.77", "5114.41").replace("1236.94", "1269.30");
  const first = await anyrouterCheckin(home, runner({ text: firstText, creditedBySite: false }), "edge-6", 60_000,
    { dbFile, sleep: noSleep, wallNow: () => at });
  assert.equal(first.checkinCredited, false);
  assert.equal(first.ok, false);
  assert.equal(first.balanceBefore, null);
  at.setDate(at.getDate() + 1);
  const secondText = CONSOLE_LOGGED_IN.replace("5121.77", "5042.16").replace("1236.94", "1366.55");
  const second = await anyrouterCheckin(home, runner({ text: secondText }), "edge-6", 60_000,
    { dbFile, sleep: noSleep, wallNow: () => at });
  assert.equal(second.spentDelta, 97.25);
  assert.equal(second.creditDelta, 25);
  assert.equal(second.checkinCredited, true);
  const calls: string[][] = [];
  const repeated = await anyrouterCheckin(home, runner({ calls }), "edge-6", 60_000,
    { dbFile, sleep: noSleep, wallNow: () => at });
  assert.equal(repeated.skipped, "already_credited_today");
  assert.ok(!calls.some((args) => args[0] === "session"));
});

test("AnyRouter 跨午夜按观测日核对，不把本次读数当成历史基线", async (t) => {
  const { home, dbFile } = await temporary(t);
  const at = new Date(2026, 9, 5, 23, 59, 59);
  insertSnapshot({ time: new Date(2026, 9, 5, 12).toISOString(), alias: "edge-6@anyrouter",
    instanceId: edge.instance_id, identity: account.anyrouterIdentity,
    balance: 5114.41, totalSpent: 1269.3, ok: true, errorCode: null }, dbFile);
  const text = CONSOLE_LOGGED_IN.replace("5121.77", "5042.16").replace("1236.94", "1366.55");
  const result = await anyrouterCheckin(home, runner({ text }), "edge-6", 60_000, {
    dbFile, wallNow: () => at, sleep: async () => { at.setTime(at.getTime() + 3000); },
  });
  assert.equal(result.balanceBefore, 5114.41);
  assert.equal(result.creditDelta, 25);
  assert.equal(result.checkinCredited, true);
  assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0].time, at.toISOString());
});

test("--force 强制执行，即使当天已到账", async (t) => {
  const { home, dbFile } = await temporary(t);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  insertCheckin({
    time: new Date(Date.parse(todayStart) + 60_000).toISOString(),
    alias: "edge-6@anyrouter",
    instanceId: edge.instance_id,
    identity: "linuxdo_85789",
    ok: true, balanceBefore: 5096.77, balanceAfter: 5121.77, credited: true, errorCode: null,
  }, dbFile);
  const calls: string[][] = [];
  const result = await anyrouterCheckin(home, runner({ calls }), "edge-6", 60_000, {
    sleep: noSleep, dbFile, force: true,
  });
  assert.equal(result.skipped, undefined);
  assert.equal(result.ok, true);
  // 确实执行了导航（不再短路跳过）
  assert.ok(calls.some((c) => c[0] === "navigate"));
});

test("导航失败重试三次后报 SITE_TIMEOUT", async (t) => {
  const { home, dbFile } = await temporary(t);
  await rejectsWithCode(
    anyrouterCheckin(home, runner({ navigateExitCode: 1 }), "edge-6", 60_000, { sleep: noSleep, dbFile }),
    "SITE_TIMEOUT",
  );
});

test("session 创建成功时总预算耗尽也必须回收窗口", async (t) => {
  const { home, dbFile } = await temporary(t);
  const calls: string[][] = [];
  let clock = 0;
  const mock = runner({ calls });
  const run: Runner = async (args, options) => {
    const reply = await mock(args, options);
    if (args[0] === "session" && args[1] === "start") clock = 1000;
    return reply;
  };
  await rejectsWithCode(anyrouterCheckin(home, run, "edge-6", 1000, { now: () => clock, sleep: noSleep, dbFile }), "ANYROUTER_TIMEOUT");
  assert.ok(calls.some((args) => args[0] === "session" && args[1] === "stop"));
  assert.ok(!calls.some((args) => args[0] === "navigate" || args[0] === "click"));
  assert.equal(listCheckins({ alias: "edge-6@anyrouter" }, dbFile)[0].errorCode, "ANYROUTER_TIMEOUT");
});

test("session stop 失败时报告 CLEANUP_INCOMPLETE，但签到结果不变", async (t) => {
  const { home, dbFile } = await temporary(t);
  const reported: string[] = [];
  const result = await anyrouterCheckin(home, runner({ stopExitCode: 1 }), "edge-6", 60_000, {
    sleep: noSleep,
    dbFile,
    report: (error) => reported.push(error.code),
  });
  assert.equal(result.ok, true);
  assert.ok(reported.includes("CLEANUP_INCOMPLETE"));
});

test("账号不存在时报 ACCOUNT_NOT_FOUND", async (t) => {
  const { home, dbFile } = await temporary(t);
  await rejectsWithCode(
    anyrouterCheckin(home, runner(), "nope", 60_000, { sleep: noSleep, dbFile }),
    "ACCOUNT_NOT_FOUND",
  );
});

// ---------------------------------------------------------------------------
// 账号存储
// ---------------------------------------------------------------------------

test("anyrouterIdentity 可通过绑定写入并读回", async (t) => {
  const { home } = await temporary(t);
  const { bindAnyRouterIdentity, readStore } = await import("../src/core.ts");
  await bindAnyRouterIdentity(home, "edge-6", "linuxdo_85219", true);
  const store = await readStore(home);
  assert.equal(store.accounts[0].anyrouterIdentity, "linuxdo_85219");
  // 不能污染 AgentRouter 的身份
  assert.equal(store.accounts[0].expectedIdentity, "github_206707");
});

test("绑定位身份需要 --confirm", async (t) => {
  const { home } = await temporary(t);
  const { bindAnyRouterIdentity } = await import("../src/core.ts");
  await rejectsWithCode(bindAnyRouterIdentity(home, "edge-6", "linuxdo_85219", false), "CONFIRM_REQUIRED");
});

test("绑定身份为空时报错", async (t) => {
  const { home } = await temporary(t);
  const { bindAnyRouterIdentity } = await import("../src/core.ts");
  await rejectsWithCode(bindAnyRouterIdentity(home, "edge-6", "   ", true), "INVALID_IDENTITY");
});

test("readStore 拒绝非法 anyrouterIdentity", async (t) => {
  const { home } = await temporary(t);
  await writeFile(join(home, "accounts.json"), JSON.stringify({
    version: 1,
    accounts: [{ ...account, anyrouterIdentity: 12345 }],
  }));
  const { readStore } = await import("../src/core.ts");
  await rejectsWithCode(readStore(home), "INVALID_STORE");
});

test("账号文件仍然能被正常解析（不带 anyrouterIdentity）", async (t) => {
  const { home } = await temporary(t);
  const noIdentity = { alias: "edge-6", instanceId: edge.instance_id, expectedIdentity: "github_206707", boundAt: account.boundAt };
  await writeFile(join(home, "accounts.json"), JSON.stringify({ version: 1, accounts: [noIdentity] }));
  const { readStore } = await import("../src/core.ts");
  const store = await readStore(home);
  assert.equal(store.accounts[0].anyrouterIdentity, undefined);
  // 原文件没被改写
  const raw = await readFile(join(home, "accounts.json"), "utf8");
  assert.ok(!raw.includes("anyrouterIdentity"));
});
