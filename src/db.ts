import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

/** 签到数据库：项目根下的 zenxbrowser/checkin.db。 */
export const DEFAULT_DB_FILE = fileURLToPath(new URL("../zenxbrowser/checkin.db", import.meta.url));

/**
 * 账本里 alias 的站点归属约定：`<Profile别名>@<站点id>`，没有后缀即默认站点。
 *
 * 同一个 Edge Profile 可以在多个站点上各有一个账号（实测 edge-6：AgentRouter
 * `github_206707`、AnyRouter `linuxdo_85789`），两边的余额体系完全独立。账本因此
 * 用后缀把它们存成两条独立记录——否则同一 Profile 两站的余额会互相覆盖，
 * "当前余额"和"当日到账"都会失真。
 *
 * 这里定义解析与构造，报表按站点拆分统计时与写入侧共用同一套约定。
 */
export const DEFAULT_SITE = "agentrouter";

/** `edge-6@anyrouter` → `anyrouter`；`edge-6` → `agentrouter`。 */
export function siteOfAlias(alias: string): string {
  const index = alias.lastIndexOf("@");
  return index > 0 ? alias.slice(index + 1) : DEFAULT_SITE;
}

/** 去掉站点后缀的 Profile 别名：`edge-6@anyrouter` → `edge-6`。 */
export function baseAliasOf(alias: string): string {
  const index = alias.lastIndexOf("@");
  return index > 0 ? alias.slice(0, index) : alias;
}

/** 构造带站点后缀的账本 alias；默认站点不加后缀，保持历史记录不变。 */
export function ledgerAliasOf(alias: string, site: string): string {
  return site === DEFAULT_SITE ? alias : `${alias}@${site}`;
}

export type CheckinRecord = {
  /** 打卡完成时间（ISO 8601，UTC）。 */
  time: string;
  alias: string;
  instanceId: string;
  identity: string;
  ok: boolean;
  balanceBefore: number | null;
  balanceAfter: number | null;
  /** 是否确认到账（余额增加或出现"签到成功"提示）。 */
  credited: boolean;
  /** 失败时的错误码，成功为 null。 */
  errorCode: string | null;
};

export type CheckinRow = CheckinRecord & { id: number };

export type AccountSummary = {
  alias: string;
  identity: string;
  /** 总签到次数（含失败）。 */
  total: number;
  /** 确认到账次数。 */
  credited: number;
  /** 跨 checkins / balance_snapshots 的最近一次已知余额。 */
  currentBalance: number | null;
  /** 该余额的观测时间（UTC ISO）；null 表示从无观测点。 */
  balanceTime: string | null;
  /** 余额来自哪种观测点（checkin 或每日快照）。 */
  balanceSource: "checkin" | "snapshot" | null;
  /** 所有余额正增长之和（只统计实际增长）。 */
  totalGained: number;
  /**
   * 累计消耗：最新快照的站点"历史消耗"为锚点，加上该快照之后由签到记录反推的消耗；
   * 完全没有快照时整段由签到记录反推。只有一条观测点、无从比较时为 null。
   */
  totalSpent: number | null;
  /**
   * 近 7 天消耗（滚动窗口，按本地日计）= 累计消耗相对 7 天前的增量，与累计消耗同源。
   * null = 这段窗口里没有任何观测点，不等于"没花钱"。
   */
  recentSpent: number | null;
  /** 最近一次打卡时间（UTC ISO）。 */
  lastTime: string | null;
  /** 最近一次结果。 */
  lastOk: boolean | null;
  lastErrorCode: string | null;
  /** 该账号的每日快照条数（0 表示从未采集，消耗无从计算）。 */
  snapshots: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS checkins (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  time           TEXT    NOT NULL,
  alias          TEXT    NOT NULL,
  instance_id    TEXT    NOT NULL,
  identity       TEXT    NOT NULL,
  ok             INTEGER NOT NULL,
  balance_before REAL,
  balance_after  REAL,
  credited       INTEGER NOT NULL,
  error_code     TEXT
);
CREATE INDEX IF NOT EXISTS idx_checkins_time  ON checkins(time);
CREATE INDEX IF NOT EXISTS idx_checkins_alias ON checkins(alias, time);
`;

/**
 * 每日余额/消耗快照。签到记录只在"签到那一刻"有余额，账号被单独使用时
 * 两次签到之间的消耗完全看不见——这张表就是为周/月消耗对比留的连续观测点。
 */
const SNAPSHOT_SCHEMA = `
CREATE TABLE IF NOT EXISTS balance_snapshots (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  time         TEXT    NOT NULL,
  alias        TEXT    NOT NULL,
  instance_id  TEXT    NOT NULL,
  identity     TEXT    NOT NULL,
  balance      REAL,
  total_spent  REAL,
  ok           INTEGER NOT NULL,
  error_code   TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_time  ON balance_snapshots(time);
CREATE INDEX IF NOT EXISTS idx_snapshots_alias ON balance_snapshots(alias, time);
`;

/** 打开数据库并确保 schema 存在。目录不存在时自动创建。 */
export function openDatabase(file: string = DEFAULT_DB_FILE): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.exec(SNAPSHOT_SCHEMA);
  db.exec("PRAGMA journal_mode = WAL");
  return db;
}

/** 追加一条签到记录。目录不存在时自动创建。 */
export function insertCheckin(record: CheckinRecord, file: string = DEFAULT_DB_FILE): void {
  const db = openDatabase(file);
  try {
    db.prepare(`
      INSERT INTO checkins
        (time, alias, instance_id, identity, ok, balance_before, balance_after, credited, error_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.time,
      record.alias,
      record.instanceId,
      record.identity,
      record.ok ? 1 : 0,
      record.balanceBefore,
      record.balanceAfter,
      record.credited ? 1 : 0,
      record.errorCode,
    );
  } finally {
    db.close();
  }
}

/**
 * 指定账号在 [start, end) 区间内是否已有"确认到账"的记录。
 * 供签到前的"今天已到账"短路使用：区间用调用方算好的 UTC ISO 边界，
 * 避免把本地"今天"错算成 UTC 的前一天/后一天。
 */
export function hasCreditedBetween(
  alias: string,
  start: string,
  end: string,
  file: string = DEFAULT_DB_FILE,
): boolean {
  const db = openDatabase(file);
  try {
    const row = db.prepare(
      "SELECT 1 AS hit FROM checkins WHERE alias = ? AND credited = 1 AND time >= ? AND time < ? LIMIT 1",
    ).get(alias, start, end);
    return row !== undefined;
  } finally {
    db.close();
  }
}

/**
 * 本地"今天"的 [start, end) 边界（ISO 字符串）。
 *
 * 名字沿用历史叫法，但算的是**本地零点**：`new Date(y, m, d)` 构造的是本地时间，
 * 再转 ISO。报表分天用 `localDay()`（同为本地），两边口径必须一致——否则凌晨
 * （UTC 日尚未翻页）跑的签到会被算进前一天。
 */
export function todayRange(now: Date): { start: string; end: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * 本地"今天"已确认到账（credited = 1）的账号集合。
 *
 * 供签到**开始前**的预判使用：一次查询拿到全部，避免逐账号查库。
 * 账本读不了时返回空集——宁可多跑一次，也不要因为读不到记录就漏签。
 */
export function creditedTodayAliases(now: Date, file: string = DEFAULT_DB_FILE): Set<string> {
  const { start, end } = todayRange(now);
  try {
    const db = openDatabase(file);
    try {
      const rows = db.prepare(
        "SELECT DISTINCT alias AS alias FROM checkins WHERE credited = 1 AND time >= ? AND time < ?",
      ).all(start, end) as Array<{ alias: string }>;
      return new Set(rows.map((row) => row.alias));
    } finally {
      db.close();
    }
  } catch {
    return new Set();
  }
}

function toRow(row: Record<string, unknown>): CheckinRow {
  return {
    id: row.id as number,
    time: row.time as string,
    alias: row.alias as string,
    instanceId: row.instance_id as string,
    identity: row.identity as string,
    ok: row.ok === 1,
    balanceBefore: (row.balance_before as number | null) ?? null,
    balanceAfter: (row.balance_after as number | null) ?? null,
    credited: row.credited === 1,
    errorCode: (row.error_code as string | null) ?? null,
  };
}

/** 查询明细，按时间倒序。可按账号过滤、限制条数。 */
export function listCheckins(
  options: { alias?: string; limit?: number } = {},
  file: string = DEFAULT_DB_FILE,
): CheckinRow[] {
  const db = openDatabase(file);
  try {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 500)), 5_000);
    if (options.alias) {
      const rows = db.prepare(
        "SELECT * FROM checkins WHERE alias = ? ORDER BY time DESC, id DESC LIMIT ?",
      ).all(options.alias, limit);
      return (rows as Record<string, unknown>[]).map(toRow);
    }
    const rows = db.prepare(
      "SELECT * FROM checkins ORDER BY time DESC, id DESC LIMIT ?",
    ).all(limit);
    return (rows as Record<string, unknown>[]).map(toRow);
  } finally {
    db.close();
  }
}

/**
 * 按账号汇总。三条口径：
 * 1. **账号来源 = checkins ∪ balance_snapshots**：只跑过快照却没跑过 checkin 的账号
 *    （例如刚绑定、当天靠 `zenx accounts login` 恢复登录态的账号）也必须出现在账本里，
 *    否则"账号数"会停在过去的某一个阶段；
 * 2. **当前余额 = 跨两表的最近一次已知余额**（按 time 取最新），而不是 checkins 里
 *    最后一次打卡余额——后者在签到失败时会退化成"—"甚至旧值；
 * 3. 累计到账只统计余额实际正增长；当天重复签到（credited 但余额不变）计入成功次数，
 *    不计入金额——与站点实际发放规则一致。
 * 4. 累计消耗与站点「历史消耗」对齐，近期消耗是它相对 7 天前的增量——一个回答"总共花了多少"，
 *    一个回答"最近花得快不快"，两者不是同一个问题的两种算法。
 */
export function summarizeAccounts(file: string = DEFAULT_DB_FILE): AccountSummary[] {
  const db = openDatabase(file);
  const recentCutoff = recentWindowStart(RECENT_SPENT_DAYS);
  try {
    const aliases = (db.prepare(
      "SELECT DISTINCT alias FROM checkins UNION SELECT DISTINCT alias FROM balance_snapshots",
    ).all() as { alias: string }[]).map((row) => row.alias).sort();

    const statsStmt = db.prepare(`
      SELECT
        COUNT(*)                                              AS total,
        COALESCE(SUM(CASE WHEN credited = 1 THEN 1 ELSE 0 END), 0) AS credited,
        COALESCE(SUM(CASE
              WHEN balance_after IS NOT NULL
               AND balance_before IS NOT NULL
               AND balance_after > balance_before
              THEN balance_after - balance_before ELSE 0 END), 0)  AS total_gained
      FROM checkins WHERE alias = ?
    `);
    const latestStmt = db.prepare(
      "SELECT time, ok, error_code FROM checkins WHERE alias = ? ORDER BY time DESC, id DESC LIMIT 1",
    );
    // 余额取"最近一次已知值"：与统计时点无关地回答"这个号现在有多少钱"。
    // 同一时刻快照与打卡同时存在时优先快照（它才是被刻意采集的观测点）。
    // balance > 0 的过滤：页面没渲染出余额时站点会显示 0（实测），把它当成真余额
    // 会让"当前余额"突然归零，必须当缺失处理。
    const balanceStmt = db.prepare(`
      SELECT balance, time, source FROM (
        SELECT balance_after AS balance, time, 'checkin' AS source FROM checkins
        WHERE alias = ? AND balance_after IS NOT NULL AND balance_after > 0
        UNION ALL
        SELECT balance, time, 'snapshot' AS source FROM balance_snapshots
        WHERE alias = ? AND ok = 1 AND balance IS NOT NULL AND balance > 0
      ) ORDER BY time DESC, source DESC LIMIT 1
    `);
    const identityStmt = db.prepare(`
      SELECT identity FROM (
        SELECT identity, time FROM checkins WHERE alias = ?
        UNION ALL
        SELECT identity, time FROM balance_snapshots WHERE alias = ?
      ) ORDER BY time DESC, identity LIMIT 1
    `);
    const snapshotStmt = db.prepare("SELECT COUNT(*) AS n FROM balance_snapshots WHERE alias = ?");
    // 累计消耗：最新快照的站点"历史消耗"作锚点，之后的消耗由签到记录反推补齐。
    // 三条语句都带 asOf 上界：近期消耗要用同一个算法算出"7 天前的值"，再取差分。
    const spentSnapshotStmt = db.prepare(
      "SELECT total_spent, balance, time FROM balance_snapshots WHERE alias = ? AND ok = 1 AND total_spent IS NOT NULL AND time <= ? ORDER BY time DESC, id DESC LIMIT 1",
    );
    const spentCheckinStmt = db.prepare(
      "SELECT balance_after, time FROM checkins WHERE alias = ? AND balance_after IS NOT NULL AND balance_after > 0 AND time <= ? ORDER BY time, id",
    );
    // 锚点之后（快照采集时刻之后）的签到余额，用于把快照没覆盖到的消耗补回来。
    const spentCheckinAfterStmt = db.prepare(
      "SELECT balance_after, time FROM checkins WHERE alias = ? AND balance_after IS NOT NULL AND balance_after > 0 AND time > ? AND time <= ? ORDER BY time, id",
    );
    /** 截止到 asOf 时刻的累计消耗；与"累计消耗"完全同源，只是把观测范围截断。 */
    const spentUpTo = (alias: string, asOf: string): number | null => {
      const snap = spentSnapshotStmt.get(alias, asOf) as
        { total_spent: number; balance: number | null; time: string } | undefined;
      if (snap === undefined) {
        // 完全没有可读的站点累计值：整段都由签到记录反推。
        const records = spentCheckinStmt.all(alias, asOf) as { balance_after: number; time: string }[];
        return records.length > 1
          ? spentFromBalances(records.map((r) => ({ time: r.time, balance: r.balance_after })))
          : null;
      }
      const after = spentCheckinAfterStmt.all(alias, snap.time, asOf) as { balance_after: number; time: string }[];
      // 快照自己的余额作为序列起点，才能算出"快照 → 第一次签到"之间的消耗。
      const points = snap.balance !== null && snap.balance > 0
        ? [{ time: snap.time, balance: snap.balance }, ...after.map((r) => ({ time: r.time, balance: r.balance_after }))]
        : after.map((r) => ({ time: r.time, balance: r.balance_after }));
      return round2(snap.total_spent + spentFromBalances(points));
    };

    return aliases.map((alias) => {
      const stats = statsStmt.get(alias) as { total: number; credited: number; total_gained: number };
      const last = latestStmt.get(alias) as { time: string; ok: number; error_code: string | null } | undefined;
      const balance = balanceStmt.get(alias, alias) as { balance: number; time: string; source: string } | undefined;
      const identity = identityStmt.get(alias, alias) as { identity: string } | undefined;
      const snapshots = snapshotStmt.get(alias) as { n: number };
      // 累计消耗：站点"历史消耗"只有快照采集的那一刻才准，快照一停采（实测 edge-1 最后一次
      // 快照停在 9/22，10 月全靠签到记录）之后的消耗就不能凭空抹掉——用锚点 + 之后签到反推补齐。
      const totalSpent = spentUpTo(alias, FAR_FUTURE);
      // 近期消耗 = 现在的累计消耗 − 窗口起点的累计消耗。同源差分保证它永远不会比累计还大；
      // 反过来按"每日明细"累加会在快照稀疏时重复计入跨窗口的那一大笔（实测 edge-1 曾算出
      // 802.8 > 674.59）。窗口起点之前没有基线时按 0 计，等于把已有消耗都算作近期。
      const beforeWindow = spentUpTo(alias, recentCutoff);
      // 窗口里一个观测点都没有时，差分必然是 0，但那读作"最近没花钱"是骗人的——
      // 那只是"没看到"。没观测就显示"—"，把 0 留给真正被看到却没花钱的账号。
      const observedInWindow = balance?.time !== undefined && balance.time >= recentCutoff;
      const recentSpent = totalSpent === null || !observedInWindow
        ? null
        : Math.max(0, round2(totalSpent - (beforeWindow ?? 0)));
      return {
        alias,
        identity: identity?.identity ?? "",
        total: stats.total ?? 0,
        credited: stats.credited ?? 0,
        currentBalance: balance?.balance ?? null,
        balanceTime: balance?.time ?? null,
        balanceSource: balance === undefined ? null : balance.source === "snapshot" ? "snapshot" : "checkin",
        totalGained: round2(stats.total_gained ?? 0),
        totalSpent,
        recentSpent,
        lastTime: last?.time ?? null,
        lastOk: last === undefined ? null : last.ok === 1,
        lastErrorCode: last?.error_code ?? null,
        snapshots: snapshots.n ?? 0,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * 该账号在 timeIso 之前的最后一次已知余额，连带其观测时间。
 * 观测点同时取 checkins.balance_after 与 balance_snapshots.balance——只跑过快照的账号
 * （例如从未执行 checkin 的新绑账号）也必须能建立基准，否则永远显示"无法比较"。
 * 时间一并返回：Δ消耗只有在"两个观测点之间"才等于区间消耗，调用方据此判断基准能否配对。
 */
export type BalancePoint = { balance: number; time: string };

export function lastBalancePointBefore(alias: string, timeIso: string, file: string = DEFAULT_DB_FILE): BalancePoint | null {
  const db = openDatabase(file);
  try {
    const row = db.prepare(`
      SELECT balance, time FROM (
        SELECT balance_after AS balance, time FROM checkins
        WHERE alias = ? AND balance_after IS NOT NULL AND balance_after > 0 AND time < ?
        UNION ALL
        SELECT balance, time FROM balance_snapshots
        WHERE alias = ? AND ok = 1 AND balance IS NOT NULL AND balance > 0 AND time < ?
      ) ORDER BY time DESC LIMIT 1
    `).get(alias, timeIso, alias, timeIso) as { balance?: number; time?: string } | undefined;
    if (row?.balance === undefined || typeof row.time !== "string") return null;
    return { balance: row.balance, time: row.time };
  } finally {
    db.close();
  }
}

export function lastBalanceBefore(alias: string, timeIso: string, file: string = DEFAULT_DB_FILE): number | null {
  return lastBalancePointBefore(alias, timeIso, file)?.balance ?? null;
}

/**
 * 最后一个"同时带余额与累计消耗"的快照观测点（配对观测点）。
 *
 * 为什么必须配对：真实到账 = Δ余额 + Δ消耗，但余额同时被发放和消耗影响——当天有
 * 消耗时裸余额差会小于每日额度，把已到账误判成未到账（实测 edge-8：基准 1126.31、
 * 当前 1147.49，裸差 21.18 < 25，而站点日志写着"每日签到成功 +$25"，差额 3.82 正是
 * 当天消耗）。dailyTotals 早用这个口径（见其注释），这里补上配对读数让 recheck 一致。
 *
 * 为什么不能用"最新的其余观测点"凑合：Δ消耗只在两个观测点之间的时段里等于区间消耗。
 * 若余额基准取自一条更晚的签到记录、消耗基准取自更早的快照，两者之间的那笔签到发放
 * 会被重复计入 Δ消耗，凭空凑出第二笔 25；反之基准太旧（快照停更十天）则把十天的消耗
 * 与发放一起算进今天，同样造出假到账。因此这里只返回**同一行**的配对观测点，由调用方
 * 再确认它就是最新的余额观测点（即之后没有更晚的签到记录），否则丢弃 Δ消耗、退化为
 * 只比余额——宁可漏判到账，也不凭空造一笔。
 */
export function lastPairedSnapshotBefore(
  alias: string,
  timeIso: string,
  file: string = DEFAULT_DB_FILE,
): { balance: number; totalSpent: number; time: string } | null {
  const db = openDatabase(file);
  try {
    const row = db.prepare(`
      SELECT balance, total_spent AS totalSpent, time FROM balance_snapshots
      WHERE alias = ? AND ok = 1 AND balance IS NOT NULL AND balance > 0
        AND total_spent IS NOT NULL AND time < ?
      ORDER BY time DESC LIMIT 1
    `).get(alias, timeIso) as { balance?: number; totalSpent?: number; time?: string } | undefined;
    if (row?.balance === undefined || row.totalSpent === undefined || typeof row.time !== "string") return null;
    return { balance: row.balance, totalSpent: row.totalSpent, time: row.time };
  } finally {
    db.close();
  }
}

export type SnapshotRecord = {
  /** 采集时间（ISO 8601，UTC）。 */
  time: string;
  alias: string;
  instanceId: string;
  identity: string;
  /** 当前余额；页面未渲染出余额时为 null。 */
  balance: number | null;
  /** 站点"历史消耗"累计值；读不到时为 null。差分即区间真实消耗。 */
  totalSpent: number | null;
  /** 采集是否成功（未登录/身份不符等也写快照，但记为失败，保证"每天都试过"有痕）。 */
  ok: boolean;
  errorCode: string | null;
};

export type SnapshotRow = SnapshotRecord & { id: number };

/** 追加一条余额/消耗快照。 */
export function insertSnapshot(record: SnapshotRecord, file: string = DEFAULT_DB_FILE): void {
  const db = openDatabase(file);
  try {
    db.prepare(`
      INSERT INTO balance_snapshots
        (time, alias, instance_id, identity, balance, total_spent, ok, error_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.time,
      record.alias,
      record.instanceId,
      record.identity,
      record.balance,
      record.totalSpent,
      record.ok ? 1 : 0,
      record.errorCode,
    );
  } finally {
    db.close();
  }
}

/** 查询快照明细，按时间倒序。可按账号过滤、限制条数。 */
export function listSnapshots(
  options: { alias?: string; limit?: number } = {},
  file: string = DEFAULT_DB_FILE,
): SnapshotRow[] {
  const db = openDatabase(file);
  try {
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 500)), 5_000);
    const rows = options.alias
      ? db.prepare("SELECT * FROM balance_snapshots WHERE alias = ? ORDER BY time DESC, id DESC LIMIT ?").all(options.alias, limit)
      : db.prepare("SELECT * FROM balance_snapshots ORDER BY time DESC, id DESC LIMIT ?").all(limit);
    return (rows as Record<string, unknown>[]).map((row) => ({
      id: row.id as number,
      time: row.time as string,
      alias: row.alias as string,
      instanceId: row.instance_id as string,
      identity: row.identity as string,
      balance: (row.balance as number | null) ?? null,
      totalSpent: (row.total_spent as number | null) ?? null,
      ok: row.ok === 1,
      errorCode: (row.error_code as string | null) ?? null,
    }));
  } finally {
    db.close();
  }
}

export type RangeRow = {
  alias: string;
  identity: string;
  /** 区间内签到到账（只统计余额真实增长，与报表口径一致）。 */
  credited: number;
  /** 区间内消耗（站点累计消耗的增量）；缺少起止快照时为 null。 */
  spent: number | null;
  balanceStart: number | null;
  balanceEnd: number | null;
  /** 区间内签到次数与成功次数。 */
  checkins: number;
  checkinsOk: number;
  /** 区间内快照条数（0 表示这段没有观测点，消耗无从计算）。 */
  snapshots: number;
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 站点每日签到发放的固定额度：反推消耗时要把这部分从余额变化里扣掉。 */
const DAILY_CREDIT = 25;

/** "不限时间"的上界：让带 asOf 的查询不必为"查全部"再写一份 SQL。 */
const FAR_FUTURE = "9999-12-31T23:59:59.999Z";

/**
 * 由一串按时间正序的余额反推期间消耗：上次余额 + 当日额度 − 本次余额 = 期间花掉的钱。
 * 余额同时被发放和消耗影响，只有扣掉额度后剩下的差额才是真实花费；
 * 余额增长（没签到却变多）按 0 计，绝不把发放算成负消耗。
 */
function spentFromBalances(points: { time: string; balance: number }[]): number {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1];
    const current = points[i];
    // 同一天的两次读数之间不会再次发放额度（站点每日只发一次）。用"+25"去反推，
    // 会把"当天已签到所以余额没涨"误算成"花掉了 $25"——AnyRouter 同一天多刷新
    // 一次就多一笔凭空的消耗。跨天相邻对才可反推。
    if (previous.time && localDay(previous.time) === localDay(current.time)) continue;
    sum += Math.max(0, previous.balance + DAILY_CREDIT - current.balance);
  }
  return round2(sum);
}

/**
 * 区间汇总（周/月对比用）：签到到账、真实消耗、余额起止。
 *
 * 消耗取"站点累计消耗的增量"而不是"余额差"：余额同时被发放和消耗影响，
 * 用余额差会把"没签到"误算成"花多了"。累计消耗只增不减，差分即真实花费。
 */
export function rangeSummary(startIso: string, endIso: string, file: string = DEFAULT_DB_FILE): RangeRow[] {
  const db = openDatabase(file);
  try {
    const aliases = new Set<string>();
    for (const row of db.prepare("SELECT DISTINCT alias FROM checkins").all() as { alias: string }[]) aliases.add(row.alias);
    for (const row of db.prepare("SELECT DISTINCT alias FROM balance_snapshots").all() as { alias: string }[]) aliases.add(row.alias);

    const checkinStmt = db.prepare(`
      SELECT
        COUNT(*) AS n,
        COALESCE(SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END), 0) AS ok,
        COALESCE(SUM(CASE
          WHEN balance_after IS NOT NULL AND balance_before IS NOT NULL AND balance_after > balance_before
          THEN balance_after - balance_before ELSE 0 END), 0) AS gain
      FROM checkins WHERE alias = ? AND time >= ? AND time < ?
    `);
    const snapStmt = db.prepare("SELECT balance, total_spent FROM balance_snapshots WHERE alias = ? AND time >= ? AND time < ? AND ok = 1 ORDER BY time, id");
    const beforeStmt = db.prepare("SELECT total_spent FROM balance_snapshots WHERE alias = ? AND time < ? AND ok = 1 ORDER BY time DESC, id DESC LIMIT 1");
    const identityStmt = db.prepare(`
      SELECT identity FROM (
        SELECT identity, time FROM checkins WHERE alias = ?
        UNION ALL
        SELECT identity, time FROM balance_snapshots WHERE alias = ?
      ) ORDER BY time DESC, identity LIMIT 1
    `);

    return [...aliases].sort().map((alias) => {
      const checkin = checkinStmt.get(alias, startIso, endIso) as { n: number; ok: number; gain: number };
      const snaps = snapStmt.all(alias, startIso, endIso) as { balance: number | null; total_spent: number | null }[];
      const first = snaps[0];
      const last = snaps[snaps.length - 1];
      let spent: number | null = null;
      if (last?.total_spent != null) {
        const before = beforeStmt.get(alias, startIso) as { total_spent: number | null } | undefined;
        const base = before?.total_spent ?? first?.total_spent ?? null;
        if (base != null) spent = round2(last.total_spent - base);
      }
      const identity = identityStmt.get(alias, alias) as { identity: string } | undefined;
      return {
        alias,
        identity: identity?.identity ?? "",
        credited: round2(checkin.gain ?? 0),
        spent,
        balanceStart: first?.balance ?? null,
        balanceEnd: last?.balance ?? null,
        checkins: checkin.n ?? 0,
        checkinsOk: checkin.ok ?? 0,
        snapshots: snaps.length,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * 单个站点在一天的合计。两个站点的额度互相独立（不能互转），
 * 因此报表按站点分开显示，而不是合成一个总数。
 */
export type DailySiteTotal = {
  balanceSum: number | null;
  balanceAccounts: number;
  balanceStaleAccounts: number;
  spentSum: number | null;
  spentAccounts: number;
  creditedSum: number;
  creditedAccounts: number;
};

export type DailyTotal = {
  /** 本地日（YYYY-MM-DD）。 */
  day: string;
  /**
   * 该日余额总额：每个账号取**截至该日的最后一次已知余额**（向前填充）。
   * 不再只合计"当天恰好被采集到的账号"——那样某天漏采几个号，总额就会凭空少一截。
   */
  balanceSum: number | null;
  /** 计入余额总额的账号数。 */
  balanceAccounts: number;
  /** 余额沿用更早观测点的账号数（这些号当天没被采集）。 */
  balanceStaleAccounts: number;
  /** 当日消耗（各账号"历史消耗"增量）之和；无可比基准时为 null。 */
  spentSum: number | null;
  /** 可计算消耗的账号数（需要当天与更早各有一个观测点）。 */
  spentAccounts: number;
  /** 当日签到到账（余额真实增长 + 消耗，见 creditedFromSnapshots）之和。 */
  creditedSum: number;
  /** 当日实际到账的账号数。 */
  creditedAccounts: number;
  /** 当日各账号消耗明细（快照优先，签到反推兜底），按消耗降序。 */
  spentDetails?: { alias: string; spent: number; source: "snapshot" | "checkin" }[];
  /** 按站点拆分的当日合计；站点 id 见 siteOfAlias。 */
  bySite: Record<string, DailySiteTotal>;
};

function localDay(iso: string): string {
  const date = new Date(iso);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 每日总额：余额合计、消耗合计、签到到账合计。
 *
 * 三条口径：
 * 1. **余额向前填充**：每个账号取"截至该日的最后一次已知余额"。只在当天被采集的号上求和，
 *    会让漏采的账号当天假装余额为 0/缺失，总额随之失真——宁可注明"沿用旧观测点"，
 *    也不要给出一个看起来精确的错误数字（`balanceStaleAccounts` 就是为此存在的）。
 * 2. **消耗** = 站点"历史消耗"相对上一个观测点的增量；负值（站点重置之类）视为异常不计入，
 *    宁可少算也不制造假数据。
 * 3. **到账**优先取签到记录里的余额真实增长；**没有增长记录时才退回到快照反推**
 *    （到账 = Δ余额 + Δ消耗）。后者用于补算"额度靠登录发放、checkin 记录却是失败"的账号，
 *    与上面的余额口径同理——领到的钱是真的，不该因为记录路径不同就从报表里消失。
 */
export function dailyTotals(options: { days?: number } = {}, file: string = DEFAULT_DB_FILE): DailyTotal[] {
  const db = openDatabase(file);
  try {
    const snapshots = db.prepare(
      "SELECT alias, time, balance, total_spent FROM balance_snapshots WHERE ok = 1 ORDER BY time, id",
    ).all() as { alias: string; time: string; balance: number | null; total_spent: number | null }[];

    // 签到记录的 balance_after 也是余额观测点：用户每天跑 checkin-all 但不一定跑
    // snapshot --all，只靠快照会让余额停留在最后一次快照的值（实测三天不变）。
    // 合并时签到放前、快照放后：同一天的快照覆盖签到（快照更完整，含 totalSpent）。
    const checkinBalances = db.prepare(
      "SELECT alias, time, balance_after AS balance FROM checkins WHERE balance_after IS NOT NULL AND balance_after > 0 ORDER BY time, id",
    ).all() as { alias: string; time: string; balance: number }[];
    const observations = [
      ...checkinBalances.map((row) => ({ alias: row.alias, time: row.time, balance: row.balance as number | null, totalSpent: null as number | null })),
      ...snapshots.map((row) => ({ alias: row.alias, time: row.time, balance: row.balance, totalSpent: row.total_spent ?? null })),
    ].sort((a, b) => a.time.localeCompare(b.time));

    type DayValue = { balance: number | null; totalSpent: number | null };
    /** alias → (本地日 → 该日最后一次观测值)，插入顺序即时间顺序。 */
    const perAlias = new Map<string, Map<string, DayValue>>();
    /** alias → 观测点序列（含时间与原始值），用于按真实时序反推当日到账。 */
    const points = new Map<string, { day: string; balance: number | null; totalSpent: number | null }[]>();
    for (const row of observations) {
      if (!perAlias.has(row.alias)) perAlias.set(row.alias, new Map());
      if (!points.has(row.alias)) points.set(row.alias, []);
      const day = localDay(row.time);
      // balance <= 0 不是真余额：窗口隐藏时页面渲染不出余额会读到 0，
      // 把它当真值会让"当日到账"凭空多出上千（实测 edge-p11 一次 0 → 1175 的假到账）。
      const value: DayValue = {
        balance: row.balance !== null && row.balance > 0 ? row.balance : null,
        totalSpent: row.totalSpent ?? null,
      };
      // 同一天多次采集时后写的覆盖先写的（已按时间排序）。
      perAlias.get(row.alias)!.set(day, value);
      points.get(row.alias)!.push({ day, ...value });
    }

    /** day → alias → 快照反推的当日到账：到账 = Δ余额 + Δ消耗（余额变化 = 到账 − 消耗）。 */
    const creditedFromSnapshots = new Map<string, Map<string, number>>();
    for (const [alias, series] of points) {
      for (let index = 1; index < series.length; index++) {
        const previous = series[index - 1];
        const current = series[index];
        if (current.balance === null || previous.balance === null) continue;
        const spentDelta = current.totalSpent !== null && previous.totalSpent !== null
          ? Math.max(0, current.totalSpent - previous.totalSpent)
          : 0;
        const credit = Math.max(0, round2((current.balance - previous.balance) + spentDelta));
        const byDay = creditedFromSnapshots.get(current.day) ?? new Map<string, number>();
        byDay.set(alias, credit);
        creditedFromSnapshots.set(current.day, byDay);
      }
    }

    const checkins = db.prepare("SELECT alias, time, balance_before, balance_after FROM checkins").all() as
      { alias: string; time: string; balance_before: number | null; balance_after: number | null }[];
    /** day → alias → 签到记录里的余额真实增长，优先于上面的反推值。 */
    const creditedFromCheckins = new Map<string, Map<string, number>>();
    for (const row of checkins) {
      if (row.balance_after === null || row.balance_before === null || row.balance_after <= row.balance_before) continue;
      const byDay = creditedFromCheckins.get(localDay(row.time)) ?? new Map<string, number>();
      byDay.set(row.alias, (byDay.get(row.alias) ?? 0) + (row.balance_after - row.balance_before));
      creditedFromCheckins.set(localDay(row.time), byDay);
    }

    // 签到反推消耗：上次签到后的余额 + 当日额度 − 本次签到后的余额 = 两次签到之间的全部消耗。
    // 快照的"历史消耗"需要每天跑 snapshot 才有观测点；签到记录每天都有（checkin-all 必然写
    // checkins 表），作为快照缺失时的兜底来源。
    /** day → alias → 签到反推的消耗 */
    const spentFromCheckins = new Map<string, Map<string, number>>();
    {
      const byAlias = new Map<string, { time: string; balanceAfter: number }[]>();
      for (const row of checkins) {
        if (row.balance_after === null || row.balance_after <= 0) continue;
        if (!byAlias.has(row.alias)) byAlias.set(row.alias, []);
        byAlias.get(row.alias)!.push({ time: row.time, balanceAfter: row.balance_after });
      }
      for (const [alias, records] of byAlias) {
        records.sort((a, b) => a.time.localeCompare(b.time));
        for (let i = 1; i < records.length; i++) {
          const previous = records[i - 1];
          const current = records[i];
          // 同一天不会二次发放额度：跳过同天相邻对，否则"当天已签到、余额没涨"
          // 会被反推成"花掉了 $25"（AnyRouter 同一天多刷新一次就多一笔假消耗）。
          if (localDay(previous.time) === localDay(current.time)) continue;
          const spent = Math.max(0, round2(previous.balanceAfter + DAILY_CREDIT - current.balanceAfter));
          const day = localDay(current.time);
          const byDay = spentFromCheckins.get(day) ?? new Map<string, number>();
          byDay.set(alias, spent);
          spentFromCheckins.set(day, byDay);
        }
      }
    }

    // 日期全集：有任何观测点或任何签到记录的日子都要出现在表里（哪怕当日没有余额数据）。
    const daySet = new Set<string>();
    for (const days of perAlias.values()) for (const day of days.keys()) daySet.add(day);
    for (const [alias, series] of points) for (const point of series) daySet.add(point.day);
    for (const row of checkins) daySet.add(localDay(row.time));
    const days = [...daySet].sort();

    /**
     * 一天的累加器。`all` 是所有站点之和（顶层合计字段用它，口径与历史一致）；
     * `bySite` 按站点分开累加——两个站点的钱不能互转，报表要把它们分开显示，
     * 而不是合成一个"总余额"。
     */
    type SiteEntry = { balanceSum: number; balanceAccounts: number; stale: number; spentSum: number; spentAccounts: number };
    const emptySiteEntry = (): SiteEntry => ({ balanceSum: 0, balanceAccounts: 0, stale: 0, spentSum: 0, spentAccounts: 0 });
    type Entry = { all: SiteEntry; bySite: Map<string, SiteEntry> };
    const totals = new Map<string, Entry>();
    const entryFor = (day: string): Entry => {
      const existing = totals.get(day);
      if (existing) return existing;
      const created: Entry = { all: emptySiteEntry(), bySite: new Map() };
      totals.set(day, created);
      return created;
    };
    const siteEntryFor = (entry: Entry, site: string): SiteEntry => {
      const existing = entry.bySite.get(site);
      if (existing) return existing;
      const created = emptySiteEntry();
      entry.bySite.set(site, created);
      return created;
    };

    /** day → 已有快照消耗数据的账号集合（避免与签到反推重复计数）。 */
    const snapshotSpentAliases = new Map<string, Set<string>>();
    /** day → alias → 当日消耗明细。 */
    const spentDetail = new Map<string, Map<string, { spent: number; source: "snapshot" | "checkin" }>>();

    for (const [alias, series] of points) {
      const site = siteOfAlias(alias);
      // 观测点按本地日压缩：同一天多次采集以最后一次为准。
      const observations: { day: string; balance: number | null; totalSpent: number | null }[] = [];
      const index = new Map<string, number>();
      for (const point of series) {
        if (point.balance === null && point.totalSpent === null) continue;
        const existing = index.get(point.day);
        if (existing === undefined) {
          index.set(point.day, observations.length);
          observations.push({ day: point.day, balance: point.balance, totalSpent: point.totalSpent });
          continue;
        }
        const target = observations[existing];
        if (point.balance !== null) target.balance = point.balance;
        if (point.totalSpent !== null) target.totalSpent = point.totalSpent;
      }

      // 消耗：相邻两个观测点的"历史消耗"增量，记在较晚那个观测点所在的日子。
      // 「历史消耗」是站点侧只增不减的累计计数器，读数变小只有两种可能：
      // a) 页面未渲染完整，消耗栏显示占位 $0 而真值没出来（实测 2026-12-04
      //    edge-5 的 total_spent=0 快照让 12-06 报表凭空多出 $2351.51 当日消耗——
      //    负 delta 被跳过但基准被拉到 0，次日真实读数全额成了"假消耗"）；
      // b) 站点真的重置了计数器。两者从数据上无法区分，统一按"该观测点无效"处理：
      //    跳过且**不更新基准**。站点重置后的新消耗在计数器涨回旧基准前会被漏报，
      //    宁可少算也不制造假数据（与"负值不计入"的既有口径一致）。
      let previousSpent: number | null = null;
      for (const observation of observations) {
        if (observation.totalSpent === null) continue;
        if (previousSpent !== null && observation.totalSpent < previousSpent) continue;
        if (previousSpent !== null) {
          const delta = observation.totalSpent - previousSpent;
          const entry = entryFor(observation.day);
          const siteEntry = siteEntryFor(entry, site);
          entry.all.spentSum += delta;
          entry.all.spentAccounts += 1;
          siteEntry.spentSum += delta;
          siteEntry.spentAccounts += 1;
          let aliases = snapshotSpentAliases.get(observation.day);
          if (!aliases) { aliases = new Set(); snapshotSpentAliases.set(observation.day, aliases); }
          aliases.add(alias);
          let dayDetail = spentDetail.get(observation.day);
          if (!dayDetail) { dayDetail = new Map(); spentDetail.set(observation.day, dayDetail); }
          dayDetail.set(alias, { spent: round2(delta), source: "snapshot" });
        }
        previousSpent = observation.totalSpent;
      }

      // 余额：向前填充到该观测点之后的每一天，并注明是否沿用了更早的观测点。
      let cursor = 0;
      let carried: number | null = null;
      for (const day of days) {
        while (cursor < observations.length && observations[cursor].day <= day) {
          if (observations[cursor].balance !== null) carried = observations[cursor].balance;
          cursor += 1;
        }
        if (carried === null) continue;
        const entry = entryFor(day);
        const siteEntry = siteEntryFor(entry, site);
        entry.all.balanceSum += carried;
        entry.all.balanceAccounts += 1;
        siteEntry.balanceSum += carried;
        siteEntry.balanceAccounts += 1;
        const observedDay = cursor > 0 ? observations[cursor - 1].day : null;
        if (observedDay !== day) {
          entry.all.stale += 1;
          siteEntry.stale += 1;
        }
      }
    }

    const result = days.map((day) => {
      const entry = totals.get(day);
      // 到账：先取签到记录的真实增长；同一账号同一天没有增长记录时才用快照反推的数值。
      const fromCheckins = creditedFromCheckins.get(day) ?? new Map<string, number>();
      const fromSnapshots = creditedFromSnapshots.get(day) ?? new Map<string, number>();
      let creditedSum = 0;
      const aliases = new Set<string>();
      /** 站点 → 当日到账合计 / 计入到账的账号集合。 */
      const creditedBySite = new Map<string, number>();
      const creditedAliasesBySite = new Map<string, Set<string>>();
      const addCredited = (alias: string, value: number, countAlias: boolean) => {
        const site = siteOfAlias(alias);
        creditedBySite.set(site, (creditedBySite.get(site) ?? 0) + value);
        if (countAlias) {
          const set = creditedAliasesBySite.get(site) ?? new Set<string>();
          set.add(alias);
          creditedAliasesBySite.set(site, set);
        }
      };
      for (const [alias, value] of fromCheckins) {
        creditedSum += value;
        aliases.add(alias);
        addCredited(alias, value, true);
      }
      for (const [alias, value] of fromSnapshots) {
        if (fromCheckins.has(alias)) continue;   // 签到口径优先，避免重复计数
        creditedSum += value;
        const counts = value > 0;
        if (counts) aliases.add(alias);
        addCredited(alias, value, counts);
      }
      // 消耗：快照优先；没有快照消耗的账号用签到反推兜底，两者不重复计数。
      const checkinSpent = spentFromCheckins.get(day) ?? new Map<string, number>();
      const snapAliases = snapshotSpentAliases.get(day) ?? new Set<string>();
      let extraSpent = 0;
      let extraAccounts = 0;
      /** 站点 → 签到反推的消耗与账号数（快照消耗优先，两者不重复计数）。 */
      const extraBySite = new Map<string, { spent: number; accounts: number }>();
      const dayDetail = spentDetail.get(day) ?? new Map<string, { spent: number; source: "snapshot" | "checkin" }>();
      for (const [alias, spent] of checkinSpent) {
        if (snapAliases.has(alias)) continue;
        extraSpent += spent;
        extraAccounts += 1;
        const site = siteOfAlias(alias);
        const bucket = extraBySite.get(site) ?? { spent: 0, accounts: 0 };
        bucket.spent += spent;
        bucket.accounts += 1;
        extraBySite.set(site, bucket);
        dayDetail.set(alias, { spent, source: "checkin" });
      }
      const totalSpentSum = (entry?.all.spentSum ?? 0) + extraSpent;
      const totalSpentAccounts = (entry?.all.spentAccounts ?? 0) + extraAccounts;

      // 按站点拆分：余额/消耗来自 entry.bySite，到账与签到反推消耗按 alias 站点归类。
      // 两个站点的额度不能互转，报表要的是"每站各有多少"，不是一个加总数字。
      const siteIds = new Set<string>([
        ...(entry?.bySite.keys() ?? []), ...creditedBySite.keys(), ...extraBySite.keys(),
      ]);
      const bySite: Record<string, DailySiteTotal> = {};
      for (const site of siteIds) {
        const se = entry?.bySite.get(site);
        const extra = extraBySite.get(site) ?? { spent: 0, accounts: 0 };
        const spentAccounts = (se?.spentAccounts ?? 0) + extra.accounts;
        const credited = creditedBySite.get(site) ?? 0;
        bySite[site] = {
          balanceSum: se && se.balanceAccounts > 0 ? round2(se.balanceSum) : null,
          balanceAccounts: se?.balanceAccounts ?? 0,
          balanceStaleAccounts: se?.stale ?? 0,
          spentSum: spentAccounts > 0 ? round2((se?.spentSum ?? 0) + extra.spent) : null,
          spentAccounts,
          creditedSum: round2(credited),
          creditedAccounts: creditedAliasesBySite.get(site)?.size ?? 0,
        };
      }
      return {
        day,
        balanceSum: entry && entry.all.balanceAccounts > 0 ? round2(entry.all.balanceSum) : null,
        balanceAccounts: entry?.all.balanceAccounts ?? 0,
        balanceStaleAccounts: entry?.all.stale ?? 0,
        spentSum: totalSpentAccounts > 0 ? round2(totalSpentSum) : null,
        spentAccounts: totalSpentAccounts,
        creditedSum: round2(creditedSum),
        creditedAccounts: aliases.size,
        bySite,
        spentDetails: dayDetail.size > 0
          ? [...dayDetail.entries()].map(([alias, d]) => ({ alias, spent: d.spent, source: d.source }))
              .sort((a, b) => b.spent - a.spent)
          : undefined,
      };
    });
    const limit = options.days === undefined ? result.length : Math.max(0, Math.floor(options.days));
    return limit >= result.length ? result : result.slice(result.length - limit);
  } finally {
    db.close();
  }
}

/** "近期消耗"的窗口天数（本地日，滚动）。报表文案里也写着这个数，改这里要同步。 */
export const RECENT_SPENT_DAYS = 7;

/**
 * 近期消耗窗口的起点：今天在内的 N 个本地日的零点（UTC ISO）。
 * 用本地日而不是"此刻减 N×24h"，否则一天里不同时刻打开报表会得到不同的窗口。
 */
function recentWindowStart(days: number = RECENT_SPENT_DAYS): string {
  const start = new Date();
  start.setDate(start.getDate() - (Math.max(1, days) - 1));
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

/**
 * 供报表使用的时间序列：每个账号按时间正序的余额点。
 *
 * 同时收录每日快照：只靠签到记录的话，从未跑过 checkin 的账号在趋势图上完全消失，
 * 而且两次签到之间的余额变化也看不见。
 */
export function balanceSeries(
  file: string = DEFAULT_DB_FILE,
): { alias: string; points: { time: string; balance: number }[] }[] {
  const db = openDatabase(file);
  try {
    const rows = db.prepare(`
      SELECT alias, time, balance FROM (
        SELECT alias, time, balance_after AS balance FROM checkins
        WHERE balance_after IS NOT NULL AND balance_after > 0
        UNION ALL
        SELECT alias, time, balance FROM balance_snapshots
        WHERE ok = 1 AND balance IS NOT NULL AND balance > 0
      ) ORDER BY alias, time
    `).all() as Record<string, unknown>[];
    const byAlias = new Map<string, { time: string; balance: number }[]>();
    for (const row of rows) {
      const alias = row.alias as string;
      if (!byAlias.has(alias)) byAlias.set(alias, []);
      byAlias.get(alias)!.push({ time: row.time as string, balance: row.balance as number });
    }
    return [...byAlias.entries()].map(([alias, points]) => ({ alias, points }));
  } finally {
    db.close();
  }
}


