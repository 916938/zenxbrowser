/**
 * AnyRouter 签到：在 /profile 核对公开用户名后点击一次签到按钮，不退出重登。
 * 根据站点成功状态与余额/消耗差核验；刷新资料读数后就地保存每日快照。
 */

import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { isEdge, listBrowsers, protocolSupported, readStore, withStoreLock, ZenxError } from "./core.ts";
import type { Account, Runner } from "./core.ts";
import { DEFAULT_DB_FILE, hasCreditedBetween, insertCheckin, lastBalancePointBefore, lastPairedSnapshotBefore, ledgerAliasOf } from "./db.ts";
import { anyRouter } from "./sites/anyrouter.ts";
import { saveAutomaticSnapshot } from "./snapshot.ts";
import type { AutomaticSnapshotResult } from "./snapshot.ts";

export type AnyRouterCheckinDependencies = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  report?: (error: ZenxError) => void;
  dbFile?: string;
  /** 日界与观测时间；独立于超时预算的单调时钟。 */
  wallNow?: () => Date;
  /** 忽略账本的今日到账短路；页面已签到时仍不重复点击。 */
  force?: boolean;
};

const PAGE_SETTLE_MS = 3_000;
const NAVIGATE_ATTEMPTS = 3;
const NAVIGATE_RETRY_MS = 2_000;
const MAX_BASELINE_AGE_MS = 48 * 60 * 60_000;
const EVAL_TEXT_MAX_LENGTH = 20_000;
const OBSERVE_MAX_LENGTH = 100_000;
const CHECKIN_POLL_ATTEMPTS = 3;
const CHECKIN_POLL_MS = 1_000;

export function findAnyRouterCheckinButton(observation: string): { ref: string; label: string; disabled: boolean } | null {
  const buttons: { ref: string; label: string; disabled: boolean }[] = [];
  for (const match of observation.matchAll(/^\s*@(e\d+)\s+button\s+("(?:[^"\\]|\\.)*")([^\r\n]*)$/gm)) {
    const label = JSON.parse(match[2]) as string;
    if (!anyRouter.checkinLabels.includes(label)) continue;
    buttons.push({ ref: `@${match[1]}`, label, disabled: match[3].includes("[disabled]") });
  }
  if (buttons.length > 1) throw new ZenxError("ANYROUTER_CHECKIN_BUTTON_AMBIGUOUS", "AnyRouter 出现多个签到按钮；未点击，请人工核对资料页。");
  return buttons[0] ?? null;
}

export function anyRouterDomClickScript(label: string): string {
  return `(() => {
    if (location.origin !== "https://anyrouter.top" || location.pathname.replace(/\\/+$/, "") !== "/profile") return { clicked: false };
    const label = ${JSON.stringify(label)};
    const buttons = Array.from(document.querySelectorAll("button, [role=button]")).filter(node => {
      const name = (node.getAttribute("aria-label") || node.innerText || node.textContent || "").trim();
      const style = getComputedStyle(node);
      return name === label && node.getClientRects().length > 0 && style.display !== "none" && style.visibility !== "hidden";
    });
    if (buttons.length !== 1) return { clicked: false };
    const button = buttons[0];
    if (button.disabled || button.getAttribute("aria-disabled") === "true" || typeof button.click !== "function") return { clicked: false };
    button.click();
    return { clicked: true };
  })()`;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSessionStart(raw: string): string {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new ZenxError("SESSION_START_FAILED", "session start 响应不是有效 JSON；停止，不重试。"); }
  if (!object(value) || typeof value.session_id !== "string" || !/^[a-z0-9]{4,12}$/i.test(value.session_id)) {
    throw new ZenxError("SESSION_START_FAILED", "session start 响应缺少有效 session_id；停止，不重试。");
  }
  return value.session_id;
}

function parseEvaluate(raw: string): string {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new ZenxError("EVAL_FAILED", "页面求值返回无效 JSON；停止，不重试。"); }
  if (!object(value) || value.ok !== true || typeof value.value !== "string") {
    throw new ZenxError("EVAL_FAILED", "无法读取页面正文；停止，不重试。");
  }
  if ([...value.value].length > EVAL_TEXT_MAX_LENGTH) {
    throw new ZenxError("EVAL_FAILED", "页面正文过长，拒绝解析；停止，不重试。");
  }
  return value.value;
}

/** 读到 0 一律当缺失：窗口隐藏时页面渲染不出余额（与 console.ts 同口径）。 */
function extractBalance(text: string): number | null {
  const value = anyRouter.parse.balance(text);
  return value !== null && value > 0 ? value : null;
}

function deadlineBudget(timeoutMs: number, deps: AnyRouterCheckinDependencies): () => number {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new ZenxError("INVALID_TIMEOUT", "签到预算必须是 1–300000 毫秒的整数。");
  }
  const now = deps.now ?? (() => performance.now());
  const deadline = now() + timeoutMs;
  return () => {
    const budget = Math.floor(deadline - now());
    if (budget < 1) throw new ZenxError("ANYROUTER_TIMEOUT", "签到总预算已耗尽；停止，不重试。");
    return budget;
  };
}

/** 本地"今天"对应的 UTC 区间 [start, end)。 */
function todayUtcRange(now: Date): { start: string; end: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * AnyRouter 账本的 alias 后缀，与 AgentRouter 记录区分。
 *
 * 同一个 Edge Profile 在 AgentRouter 与 AnyRouter 上是两个不同的站点账号
 * （实测 edge-6：AgentRouter `github_206707`、AnyRouter `linuxdo_85789`），
 * 余额体系也完全独立（$1276 vs $5121）。不加后缀会让两者在账本与报表里
 * 混成一个账号，余额来回跳、当日到账凭空翻倍。
 */
export function ledgerAlias(alias: string): string {
  return ledgerAliasOf(alias, "anyrouter");
}

async function recordCheckin(
  account: Account,
  result: AnyRouterCheckinResult | null,
  error: unknown,
  dbFile?: string,
): Promise<void> {
  try {
    insertCheckin({
      time: result?.observedAt ?? new Date().toISOString(),
      alias: ledgerAlias(account.alias),
      instanceId: account.instanceId,
      identity: account.anyrouterIdentity ?? account.expectedIdentity,
      ok: result?.ok ?? false,
      balanceBefore: result?.balanceBefore ?? null,
      balanceAfter: result?.balanceAfter ?? null,
      credited: result?.checkinCredited ?? false,
      errorCode: result?.code ?? (error instanceof ZenxError ? error.code : error instanceof Error ? "COMMAND_FAILED" : null),
    }, dbFile ?? DEFAULT_DB_FILE);
  } catch {
    // 数据库写入失败不影响签到结果。
  }
}

export type AnyRouterCheckinResult = {
  ok: boolean;
  alias: string;
  instanceId: string;
  identity: string;
  balanceBefore: number | null;
  balanceAfter: number | null;
  /** 站点「历史消耗」累计值；读不到为 null。差分即真实消耗。 */
  totalSpent?: number | null;
  observedAt?: string;
  snapshot?: AutomaticSnapshotResult;
  baselineTotalSpent?: number | null;
  balanceDelta?: number | null;
  spentDelta?: number | null;
  creditDelta?: number | null;
  checkinReward?: number | null;
  siteCheckedIn?: boolean;
  checkinCredited: boolean;
  /** 当天已到账或页面已签到时跳过，不重复点击。 */
  skipped?: "already_credited_today" | "already_checked_in";
  code?: string;
};

/** 核对资料页身份、点击签到并采集本轮配对余额/消耗。 */
export async function anyrouterCheckin(
  home: string,
  run: Runner,
  alias: string,
  timeoutMs: number = 60_000,
  dependencies: AnyRouterCheckinDependencies = {},
): Promise<AnyRouterCheckinResult> {
  const remaining = deadlineBudget(timeoutMs, dependencies);
  const sleep = dependencies.sleep ?? delay;
  return withStoreLock(home, async () => {
    const store = await readStore(home);
    const account = store.accounts.find((item) => item.alias === alias);
    if (!account) throw new ZenxError("ACCOUNT_NOT_FOUND", "账号别名尚未绑定；请先核对并绑定精确实例 ID。");
    if (!account.anyrouterIdentity) {
      throw new ZenxError("ANYROUTER_NOT_BOUND", `账号未绑定 AnyRouter 身份；请先运行 zenx accounts bind-anyrouter ${alias} --identity <站点用户名> --confirm。`);
    }

    // ① 前置检查：离线/错浏览器/协议不符直接返回，不启动 session。
    const browsers = await listBrowsers(run, {
      timeoutMs: Math.min(60_000, remaining()),
      env: { BSK_BROWSER_WAIT_MS: "0" },
    });
    remaining();
    const browser = browsers.find((item) => item.instance_id === account.instanceId);
    const connection = !browser ? "offline" : !isEdge(browser) ? "wrong_browser" : !protocolSupported(browser) ? "unsupported_protocol" : "online";
    if (connection !== "online") {
      const error = new ZenxError(connection.toUpperCase(), `账号未通过前置检查（${connection}）；未启动隔离窗口，不重试。`);
      await recordCheckin(account, null, error, dependencies.dbFile);
      return {
        ok: false, alias: account.alias, instanceId: account.instanceId,
        identity: account.anyrouterIdentity, balanceBefore: null, balanceAfter: null,
        checkinCredited: false, code: connection.toUpperCase(),
      };
    }

    // 账本已确认到账时不开窗；--force 仅绕过这里，仍尊重页面已签到状态。
    const { start, end } = todayUtcRange((dependencies.wallNow ?? (() => new Date()))());
    let creditedToday = false;
    if (dependencies.force !== true) {
      try { creditedToday = hasCreditedBetween(ledgerAlias(alias), start, end, dependencies.dbFile); }
      catch { creditedToday = false; }  // 账本读不了就照常签到，宁可多跑也不漏跑
    }
    if (creditedToday) {
      return {
        ok: true, alias: account.alias, instanceId: account.instanceId,
        identity: account.anyrouterIdentity, balanceBefore: null, balanceAfter: null,
        checkinCredited: true, skipped: "already_credited_today",
      };
    }

    // ③ 创建隔离窗口
    const startReply = await run(
      ["session", "start", "--browser-id", account.instanceId, "--width", "1280", "--height", "800", "--json"],
      { timeoutMs: Math.min(60_000, remaining()), env: { BSK_BROWSER_WAIT_MS: "0" } },
    );
    if (startReply.exitCode !== 0) {
      const error = new ZenxError("SESSION_START_FAILED", `session start 退出码 ${startReply.exitCode}；停止，不重试。`);
      await recordCheckin(account, null, error, dependencies.dbFile);
      throw error;
    }
    let sessionId: string;
    try {
      sessionId = parseSessionStart(startReply.stdout);
    } catch (error) {
      await recordCheckin(account, null, error, dependencies.dbFile);
      throw error;
    }

    const report = dependencies.report ?? ((error: ZenxError) => console.error(`${error.code}: ${error.message}`));
    let result: AnyRouterCheckinResult;
    try {
      remaining();
      result = await runAnyRouterSteps(run, sessionId, account, remaining, sleep, dependencies.dbFile, dependencies.wallNow);
      await recordCheckin(account, result, null, dependencies.dbFile);
    } catch (error) {
      await recordCheckin(account, null, error, dependencies.dbFile);
      throw error;
    } finally {
      // 无论成败必定回收 session，否则隔离窗口会残留在桌面上。
      try {
        const stopReply = await run(["session", "stop", sessionId], { timeoutMs: 30_000 });
        if (stopReply.exitCode !== 0) {
          report(new ZenxError("CLEANUP_INCOMPLETE", `签到隔离窗口可能未关闭（session stop 退出码 ${stopReply.exitCode}）；请手动关闭该 Edge 窗口。`));
        }
      } catch {
        report(new ZenxError("CLEANUP_INCOMPLETE", "签到隔离窗口可能未关闭（session stop 调用失败）；请手动关闭该 Edge 窗口。"));
      }
    }
    return result;
  });
}

async function runAnyRouterSteps(
  run: Runner,
  sessionId: string,
  account: Account,
  remaining: () => number,
  sleep: (ms: number) => Promise<void>,
  dbFile?: string,
  wallNow: () => Date = () => new Date(),
): Promise<AnyRouterCheckinResult> {
  const identity = account.anyrouterIdentity ?? "";

  const command = async (args: string[]) => {
    const reply = await run([...args, "--session", sessionId], {
      timeoutMs: Math.min(60_000, remaining()), env: { BSK_BROWSER_WAIT_MS: "0" },
    });
    remaining();
    return reply;
  };
  const readString = async (expression: string) => {
    const reply = await command(["evaluate", expression, "--json"]);
    if (reply.exitCode !== 0) throw new ZenxError("EVAL_FAILED", "无法读取 AnyRouter 页面；停止，不重试。");
    return parseEvaluate(reply.stdout);
  };
  const evaluateObject = async (expression: string) => {
    const reply = await command(["evaluate", expression, "--json"]);
    let result: unknown;
    try { result = JSON.parse(reply.stdout); }
    catch { throw new ZenxError("EVAL_FAILED", "页面求值返回无效 JSON；停止，不重试。"); }
    if (reply.exitCode !== 0 || !object(result) || result.ok !== true || !object(result.value)) {
      throw new ZenxError("EVAL_FAILED", "页面求值失败；停止，不重试。");
    }
    return result.value;
  };
  const checkLogin = (text: string) => {
    if (anyRouter.classify.loggedOut(text)) {
      throw new ZenxError("LOGGED_OUT", "AnyRouter 当前停在登录页；请在该 Profile 重新登录后重试。", { alias: account.alias });
    }
    const manual = anyRouter.classify.manualIntervention(text);
    if (manual) throw new ZenxError("MANUAL_INTERVENTION_REQUIRED", `AnyRouter 需要人工处理授权或验证（${manual}）；停止。`, { alias: account.alias });
  };
  const observe = async () => {
    const reply = await command(["observe"]);
    const text = reply.stdout.trim();
    if (reply.exitCode !== 0 || text.length > OBSERVE_MAX_LENGTH ||
        (!text.startsWith("@vom") && text !== "(empty observation — page may still be loading)")) {
      throw new ZenxError("SESSION_OBSERVE_FAILED", "无法观察 AnyRouter 签到按钮；停止，不点击。");
    }
    checkLogin(text);
    return text;
  };
  const readProfile = async () => {
    const text = await readString(`document.body.innerText.slice(0, ${anyRouter.textLimit})`);
    checkLogin(text);
    const pageIdentity = await readString(anyRouter.readCheckinIdentityScript());
    if (pageIdentity !== identity) {
      throw new ZenxError("IDENTITY_MISMATCH", "个人资料页公开用户名与绑定的 AnyRouter 身份不符或缺失；立即停止，请核对该 Profile 当前登录的站点账号。", { alias: account.alias });
    }
    return text;
  };
  const navigateProfile = async () => {
    for (let attempt = 1; ; attempt++) {
      const reply = await command(["navigate", anyRouter.checkinUrl]);
      if (reply.exitCode === 0) break;
      if (attempt >= NAVIGATE_ATTEMPTS) {
        throw new ZenxError("SITE_TIMEOUT", `导航到 AnyRouter 个人资料页失败（${NAVIGATE_ATTEMPTS} 次尝试）；停止，不重试。`);
      }
      await sleep(NAVIGATE_RETRY_MS);
    }
    await sleep(PAGE_SETTLE_MS);
    remaining();
  };

  await navigateProfile();
  let observation = "";
  let button: ReturnType<typeof findAnyRouterCheckinButton> = null;
  for (let attempt = 0; attempt < CHECKIN_POLL_ATTEMPTS; attempt++) {
    observation = await observe();
    button = findAnyRouterCheckinButton(observation);
    if (anyRouter.classify.alreadyCheckedIn(observation) || (button && !button.disabled)) break;
    if (attempt + 1 < CHECKIN_POLL_ATTEMPTS) await sleep(CHECKIN_POLL_MS);
  }
  let text = await readProfile();
  const alreadyCheckedIn = anyRouter.classify.alreadyCheckedIn(observation) || anyRouter.classify.alreadyCheckedIn(text);
  let siteCheckedIn = alreadyCheckedIn;
  let checkinReward: number | null = null;
  if (!alreadyCheckedIn) {
    if (!button || button.disabled) {
      throw new ZenxError(button ? "ANYROUTER_CHECKIN_BUTTON_DISABLED" : "ANYROUTER_CHECKIN_BUTTON_NOT_FOUND", "未找到唯一可用的签到按钮；未点击，请核对 AnyRouter 个人资料页。", { alias: account.alias });
    }
    const window = await evaluateObject("(() => ({ visible: document.visibilityState === 'visible' }))()");
    if (typeof window.visible !== "boolean") throw new ZenxError("WINDOW_NOT_INTERACTIVE", "无法检查隔离窗口状态；未点击。");
    if (window.visible) {
      const reply = await command(["click", "--ref", button.ref]);
      if (reply.exitCode !== 0) throw new ZenxError("ANYROUTER_CHECKIN_CLICK_FAILED", "签到点击未确认；停止，不自动重试，请只读核对站点状态。", { alias: account.alias });
    } else {
      const reply = await evaluateObject(anyRouterDomClickScript(button.label));
      if (reply.clicked !== true) throw new ZenxError("ANYROUTER_CHECKIN_CLICK_FAILED", "隐藏窗口中未能点击唯一可用的签到按钮；停止，不重试。", { alias: account.alias });
    }
    for (let attempt = 0; attempt < CHECKIN_POLL_ATTEMPTS; attempt++) {
      await sleep(CHECKIN_POLL_MS);
      observation = await observe();
      siteCheckedIn = anyRouter.classify.alreadyCheckedIn(observation) || anyRouter.classify.checkinSucceeded(observation);
      checkinReward = anyRouter.parse.checkinReward(observation);
      if (siteCheckedIn) break;
    }
    // 卡片和余额更新可能不同步，toast 也可能已消失；只读重载一次，绝不再次点击。
    await navigateProfile();
    text = await readProfile();
    siteCheckedIn ||= anyRouter.classify.alreadyCheckedIn(text) || anyRouter.classify.checkinSucceeded(text);
    checkinReward ??= anyRouter.parse.checkinReward(text);
  }

  const balanceAfter = extractBalance(text);
  const totalSpent = anyRouter.parse.totalSpent(text);

  const observed = wallNow();
  const observedAt = observed.toISOString();
  const { start } = todayUtcRange(observed);
  let baseline: number | null = null;
  let baselineFresh = false;
  let baselineTotalSpent: number | null = null;
  try {
    const alias = ledgerAlias(account.alias);
    const latest = lastBalancePointBefore(alias, start, dbFile);
    baseline = latest?.balance ?? null;
    baselineFresh = latest !== null && observed.getTime() - Date.parse(latest.time) <= MAX_BASELINE_AGE_MS;
    const paired = lastPairedSnapshotBefore(alias, start, dbFile);
    // 旧余额差仅作诊断，不能把多日积累的发放算作今日到账。
    if (paired && latest && baselineFresh && paired.time === latest.time && paired.balance === latest.balance) {
      baselineTotalSpent = paired.totalSpent;
    }
  } catch {
    // 保留已读到的余额；缺少配对读数时仅按余额差核对。
  }
  const balanceDelta = baseline !== null && balanceAfter !== null
    ? Math.round((balanceAfter - baseline) * 100) / 100 : null;
  const spentDelta = baselineTotalSpent !== null && totalSpent !== null && totalSpent >= baselineTotalSpent
    ? Math.round((totalSpent - baselineTotalSpent) * 100) / 100 : null;
  const creditDelta = balanceDelta === null ? null : Math.round((balanceDelta + (spentDelta ?? 0)) * 100) / 100;
  // 随机奖励不设固定额度门槛；消费抵扣后净增为正，或站点明确成功/已签到即可确认。
  const checkinCredited = siteCheckedIn || (baselineFresh && creditDelta !== null && creditDelta > 0);

  const snapshot = saveAutomaticSnapshot({
    time: observedAt, alias: ledgerAlias(account.alias), instanceId: account.instanceId,
    identity, balance: balanceAfter, totalSpent, ok: true, errorCode: null,
  }, dbFile ?? DEFAULT_DB_FILE);

  return {
    ok: checkinCredited,
    alias: account.alias,
    instanceId: account.instanceId,
    identity,
    balanceBefore: baseline,
    balanceAfter,
    checkinCredited,
    totalSpent,
    observedAt,
    snapshot,
    baselineTotalSpent,
    balanceDelta,
    spentDelta,
    creditDelta,
    checkinReward,
    siteCheckedIn,
    skipped: alreadyCheckedIn ? "already_checked_in" : undefined,
    code: checkinCredited ? undefined : "ANYROUTER_CHECKIN_UNCONFIRMED",
  };
}
