import { ZenxError } from "./core.ts";
import type { Runner } from "./core.ts";
import { agentRouter } from "./sites/agentrouter.ts";
import type { ReadableSite } from "./sites/readable.ts";

const PAGE_SETTLE_MS = 2_000;
const SESSION_TEXT_MAX_LENGTH = 20_000;

export type ConsoleState = {
  text: string;
  login: "logged_in" | "logged_out" | "manual_intervention";
  identityMatch: boolean;
  balance: number | null;
  /** 站点"历史消耗"累计值；这是做消耗对比的权威口径（差分即得区间消耗）。 */
  totalSpent: number | null;
  siteCheckedIn: boolean;
  pageFeature?: string;
};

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
  catch { throw new ZenxError("RECHECK_EVAL_FAILED", "页面求值返回无效 JSON；停止，不重试。"); }
  if (!object(value) || value.ok !== true || typeof value.value !== "string") {
    throw new ZenxError("RECHECK_EVAL_FAILED", "无法读取页面正文；停止，不重试。");
  }
  if ([...value.value].length > SESSION_TEXT_MAX_LENGTH) {
    throw new ZenxError("RECHECK_EVAL_FAILED", "页面正文过长，拒绝解析；停止，不重试。");
  }
  return value.value;
}

/**
 * 控制台上的"当前余额 $X"。页面没渲染出来时返回 null（不算失败）。
 * 怎么认由站点适配器决定（中英文、不同站点各自的文案），这里只转发。
 *
 * 读到 0 一律当缺失（返回 null）：窗口被遮挡/最小化/在后台时页面渲染不出余额，
 * 站点给的是 $0 这类占位读数。0 若被当成真值，下游只会看到"余额没涨"，把一次
 * 真实到账判成 CHECKIN_UNCONFIRMED——实测 2026-10-02 一轮签到里 8 个账号同时
 * 读到 0，其中 edge-8 的当日 25 额度因此整轮丢失。账本层早已按 >0 过滤
 * （见 db.ts 的余额观测点与 dailyTotals），这里把同一约定提到读取端，让所有
 * 消费方口径一致。适配器保留原值（parse.balance 不做去 0），它只负责"照实读"。
 */
export function extractBalance(text: string, site: ReadableSite = agentRouter): number | null {
  const value = site.parse.balance(text);
  return value !== null && value > 0 ? value : null;
}

/**
 * 控制台上的"历史消耗 $X"——站点累计消耗，不是区间消耗。
 * 两个时点的差值才是某段时间真实花掉的钱，用它对比比用余额差更可靠：
 * 余额同时被签到发放和消耗影响，缺口法会把"没签到"误算成"花多了"。
 */
export function extractTotalSpent(text: string, site: ReadableSite = agentRouter): number | null {
  return site.parse.totalSpent(text);
}

/**
 * 在隔离窗口里读一次控制台（只读：不退出、不重登录、不点击）。
 * 隔离窗口在返回前必定回收；失败也一样，不留窗口在桌面。
 *
 * `site` 决定读哪个站点：默认 AgentRouter（保持既有调用方不变），
 * 传入其他适配器即可让 snapshot / recheck 这类只读能力支持新站点。
 */
export async function readConsoleState(
  run: Runner,
  instanceId: string,
  expectedIdentity: string,
  remaining: () => number,
  sleep: (ms: number) => Promise<void>,
  site: ReadableSite = agentRouter,
): Promise<ConsoleState> {
  const startReply = await run(
    ["session", "start", "--browser-id", instanceId, "--width", "1280", "--height", "800", "--json"],
    { timeoutMs: Math.min(60_000, remaining()), env: { BSK_BROWSER_WAIT_MS: "0" } },
  );
  remaining();
  if (startReply.exitCode !== 0) {
    throw new ZenxError("SESSION_START_FAILED", `session start 退出码 ${startReply.exitCode}；停止，不重试。`);
  }
  const sessionId = parseSessionStart(startReply.stdout);
  try {
    const navigate = await run(["navigate", site.consoleUrl, "--session", sessionId], {
      timeoutMs: Math.min(60_000, remaining()), env: { BSK_BROWSER_WAIT_MS: "0" },
    });
    remaining();
    if (navigate.exitCode !== 0) throw new ZenxError("SITE_TIMEOUT", `导航到 ${site.name} 控制台失败；停止，不重试。`);
    await sleep(PAGE_SETTLE_MS);
    remaining();
    const evaluate = await run(["evaluate", `document.body.innerText.slice(0, ${site.textLimit})`, "--json", "--session", sessionId], {
      timeoutMs: Math.min(60_000, remaining()), env: { BSK_BROWSER_WAIT_MS: "0" },
    });
    remaining();
    const text = parseEvaluate(evaluate.stdout);
    let identityMatch = site.identityMatches(text, expectedIdentity);
    if (site.readIdentityScript && !site.classify.loggedOut(text)) {
      const identityReply = await run(["evaluate", site.readIdentityScript(), "--json", "--session", sessionId], {
        timeoutMs: Math.min(60_000, remaining()), env: { BSK_BROWSER_WAIT_MS: "0" },
      });
      remaining();
      identityMatch = parseEvaluate(identityReply.stdout) === expectedIdentity;
    }
    const manual = site.classify.manualIntervention(text);
    const balance = extractBalance(text, site);
    const totalSpent = extractTotalSpent(text, site);
    const state: ConsoleState = {
      text,
      login: manual ? "manual_intervention" : site.classify.loggedOut(text) ? "logged_out" : "logged_in",
      identityMatch,
      balance,
      // 「历史消耗」读到 0 而「当前余额」同时读不到 → 消耗栏是页面未渲染完的
      // 占位 $0，不是真值：两者在同一张卡片上，真值 0（新号从未消费）必然伴随
      // 可读余额。占位 0 一旦入库，会把差分基准拉到 0，让下一个真实读数凭空
      // 多出一大笔"消耗"（实测 2026-12-04 edge-5：total_spent=0 的快照使 12-06
      // 报表当日消耗虚增 $2351.51）。checkin 路径不受影响：它走
      // saveAutomaticSnapshot 的 balance>0 完整性门槛，占位 0 会被记为 ok=0。
      totalSpent: balance === null && totalSpent === 0 ? null : totalSpent,
      siteCheckedIn: site.classify.alreadyCheckedIn(text),
    };
    return manual ? { ...state, pageFeature: manual } : state;
  } finally {
    // 无论成败必定回收；固定预算且不依赖 remaining()：预算耗尽时 remaining() 本身会抛错。
    await run(["session", "stop", sessionId], { timeoutMs: 30_000 }).catch(() => undefined);
  }
}
