/**
 * AnyRouter 站点适配器：/profile 点击签到，/dashboard/overview 保留给只读采集。
 * 个人资料页公开显示用户名、当前余额、总用量和每日签到状态；奖励为随机额度。
 */

import type { ReadableSite } from "./readable.ts";

export type PageText = string;

/** AnyRouter 适配器：满足只读能力接口，另带本站专用的登录态判定。 */
export type AnyRouterAdapter = ReadableSite & {
  domain: string;
  origin: string;
  checkinUrl: string;
  checkinLabels: readonly string[];
  readCheckinIdentityScript: () => string;
  parse: ReadableSite["parse"] & {
    checkinReward: (text: PageText) => number | null;
  };
  classify: ReadableSite["classify"] & {
    /** 页面是否处于已登录状态（有控制台导航或问候语）。 */
    loggedIn: (text: PageText) => boolean;
    /** 提取问候语中的站点身份（"晚上好，linuxdo_85789"）。 */
    identity: (text: PageText) => string | null;
    checkinSucceeded: (text: PageText) => boolean;
  };
};

function money(match: RegExpExecArray | null): number | null {
  if (!match) return null;
  const value = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

/** 问候语里的站点身份："👋晚上好，linuxdo_85789" → "linuxdo_85789"。 */
function greetingIdentity(text: PageText): string | null {
  const match = /(?:早上好|下午好|晚上好|你好)[，,]\s*(\S+)/.exec(text);
  return match ? match[1] : null;
}

/** 新版将当前登录用户保存在 localStorage.user；只取用户名，绝不读取访问令牌。 */
export function readUserIdentityScript(): string {
  return `(() => {
    try {
      const user = JSON.parse(localStorage.getItem("user") || "null");
      return user && typeof user.username === "string" ? user.username : "";
    } catch { return ""; }
  })()`;
}

export const anyRouter: AnyRouterAdapter = {
  id: "anyrouter",
  name: "AnyRouter",
  domain: "anyrouter.top",
  origin: "https://anyrouter.top",
  consoleUrl: "https://anyrouter.top/dashboard/overview",
  checkinUrl: "https://anyrouter.top/profile",
  checkinLabels: ["立即签到", "签到", "Check in", "Check in now"],
  dailyCredit: 25,
  textLimit: 6000,
  readIdentityScript: readUserIdentityScript,
  readCheckinIdentityScript: () => `(() => {
    if (location.origin !== "https://anyrouter.top" || location.pathname.replace(/\\/+$/, "") !== "/profile") return "";
    const heading = document.querySelector("main h1, main h2, main h3, main h4, main h5, main h6, main [role=heading]");
    return heading?.textContent?.trim() || "";
  })()`,
  parse: {
    balance: (text) =>
      money(/剩余额度\s*(?:正常\s*)?\$([\d,]+(?:\.\d+)?)/.exec(text)) ??
      money(/当前余额\s*\$([\d,]+(?:\.\d+)?)/.exec(text)) ??
      money(/\b(?:Remaining quota|Current balance)\s*(?:Normal\s*)?\$([\d,]+(?:\.\d+)?)/i.exec(text)),
    totalSpent: (text) =>
      money(/历史使用情况\s*\$([\d,]+(?:\.\d+)?)/.exec(text)) ??
      money(/(?:历史消耗|总用量)\s*\$([\d,]+(?:\.\d+)?)/.exec(text)) ??
      money(/\b(?:Historical usage|Consumption|Total usage)\s*\$([\d,]+(?:\.\d+)?)/i.exec(text)),
    checkinReward: (text) =>
      money(/签到成功[！!，,\s]*(?:获得|奖励)\s*\$\s*([\d,]+(?:\.\d+)?)/.exec(text)) ??
      money(/Check[- ]?in successful[!,:\s]*(?:earned|received)\s*\$\s*([\d,]+(?:\.\d+)?)/i.exec(text)),
  },
  classify: {
    loggedIn: (text) =>
      text.includes("控制台") || text.includes("Console") ||
      /(?:早上好|下午好|晚上好|你好)[，,]/.test(text),
    identity: greetingIdentity,
    // 登出态判据是"登录页特征出现 **且** 问候语消失"。只看登录链接会误判：
    // 已登录的控制台页顶部同样可能带"登录"字样的无关链接。
    loggedOut: (text) =>
      greetingIdentity(text) === null &&
      (/(?:使用\s*(?:GitHub|LinuxDO)\s*继续|Continue with (?:GitHub|LinuxDO))/.test(text) ||
        /(?:用户名或电子邮件|没有账号？|Username or Email|Forgot password)/.test(text) ||
        /(?:^|\s)(?:登\s*录|注册|Sign in|Log in)(?:\s|$)/.test(text)),
    manualIntervention: (text) => {
      for (const pattern of ["Sign in to GitHub", "Authorize", "Two-factor", "Verify", "device verification"]) {
        if (text.includes(pattern)) return pattern;
      }
      return null;
    },
    alreadyCheckedIn: (text) =>
      /(?:今日|今天)已签到|^\s*已签到\s*$|\bbutton\s+"已签到"|\b(?:Already checked in(?: today)?|Checked in today)\b/im.test(text),
    checkinSucceeded: (text) =>
      /签到成功[！!，,\s]|\bCheck[- ]?in successful\b/i.test(text),
  },
  // 正文路径保留旧版兼容；新版由 readIdentityScript 精确核对 localStorage 用户名。
  identityMatches: (text, expectedIdentity) => {
    const found = greetingIdentity(text);
    return found !== null ? found === expectedIdentity : text.includes(expectedIdentity);
  },
};
