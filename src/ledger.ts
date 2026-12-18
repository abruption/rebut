import {
  monthlyBudgetPeriod,
  monthlyTransition,
  validMonthlyStartDay,
  type MonthlyCycle,
} from "./budget-cycle.js";

export interface Limits {
  dailyMicrousd: number;
  monthlyMicrousd: number;
  requestMicrousd: number;
  maxConcurrent: number;
  dailyRequests: number;
}
export interface Reservation {
  id: string;
  fingerprint: string;
  hash: string;
  profile: string;
  amount: number;
  metadata?: Record<string, unknown>;
  backgroundParams?: string;
}
export interface LedgerRow {
  principal: string;
  request_id: string;
  fingerprint: string;
  input_sha256: string;
  profile: string;
  claim: string;
  state: string;
  reserved_microusd: number;
  charged_microusd: number;
  metadata: string | null;
  background_params?: string | null;
  background_interaction_id?: string | null;
  background_deleted_at?: string | null;
}
export function monthlyCycleInsert(day: number, now: Date) {
  const t = monthlyTransition(now, day);
  // Reject a stale transition if a request has already opened the next month.
  const sql = `INSERT INTO monthly_budget_cycle(id, start_day, effective_at, bridge_month)
    SELECT 1, ?, CASE WHEN EXISTS (SELECT 1 FROM requests) THEN ? ELSE ? END,
                 CASE WHEN EXISTS (SELECT 1 FROM requests) THEN ? ELSE NULL END
    WHERE NOT EXISTS (SELECT 1 FROM requests WHERE day >= ?)
    ON CONFLICT(id) DO NOTHING`;
  const args = [
    day,
    t.effectiveForExistingLedger,
    t.effectiveForEmptyLedger,
    t.currentMonth,
    t.nextCalendarBoundary.slice(0, 10),
  ];
  return { sql, args };
}
export class Ledger {
  constructor(private db: D1Database) {}
  async get(principal: string, id: string): Promise<LedgerRow | null> {
    return this.db
      .prepare("SELECT * FROM requests WHERE principal=? AND request_id=?")
      .bind(principal, id)
      .first<LedgerRow>();
  }
  async pending(principal: string) {
    const result = await this.db
      .prepare(
        "SELECT * FROM requests WHERE principal=? AND state IN ('reserved','unknown') ORDER BY created_at DESC, request_id ASC LIMIT 101",
      )
      .bind(principal)
      .all<LedgerRow & { created_at: string }>();
    if (!result.success) throw Error("LOCAL_STORAGE_UNAVAILABLE");
    return result.results;
  }
  async backgroundReady() {
    const result = await this.db.prepare(
      `SELECT
       (SELECT COUNT(*) FROM pragma_table_info('requests')
        WHERE name IN ('background_params','background_interaction_id','background_deleted_at')) AS count,
       EXISTS (SELECT 1 FROM pragma_index_list('requests')
        WHERE name='requests_background_interaction' AND "unique"=1) AS has_unique_index`,
    ).first<{ count: number; has_unique_index: number }>();
    return result?.count === 3 && result.has_unique_index === 1;
  }
  async monthlyCycle(): Promise<MonthlyCycle | null> {
    // Unmigrated Workers keep the calendar-month path until an operator enables a cycle.
    const table = await this.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='monthly_budget_cycle'",
      )
      .first();
    if (!table) return null;
    return this.db
      .prepare(
        "SELECT start_day, effective_at, bridge_month FROM monthly_budget_cycle WHERE id=1",
      )
      .first<MonthlyCycle>();
  }
  async scheduleMonthlyCycle(day: number, now = new Date()) {
    if (!validMonthlyStartDay(day)) throw Error("INVALID_MONTHLY_START_DAY");
    if (day !== 1) {
      const { sql, args } = monthlyCycleInsert(day, now);
      await this.db
        .prepare(sql)
        .bind(...args)
        .run();
    }
    return this.monthlyCycleSetting(day);
  }
  async monthlyCycleSetting(day: number) {
    const cycle = await this.monthlyCycle();
    return {
      status:
        (cycle?.start_day ?? 1) === day
          ? ("configured" as const)
          : ("conflict" as const),
      monthly_start_day: cycle?.start_day ?? 1,
      effective_at: cycle?.effective_at ?? null,
    };
  }
  async budget(limits: Limits, now = new Date()) {
    const cycle = await this.monthlyCycle();
    const period = monthlyBudgetPeriod(now, cycle);
    const totals = await this.db
      .prepare(
        `SELECT
         COALESCE((SELECT SUM(charged_microusd) FROM requests WHERE month=?),0) AS accounted,
         (SELECT COUNT(*) FROM requests WHERE state IN ('reserved','unknown')) AS unresolved`,
      )
      .bind(period.key)
      .first<{ accounted: number; unresolved: number }>();
    if (!totals) throw Error("BUDGET_STATUS_UNAVAILABLE");
    return {
      monthly_start_day: cycle?.start_day ?? 1,
      effective_at: cycle?.effective_at ?? null,
      period_start: period.start,
      next_reset_at: period.end,
      monthly_accounted_microusd: totals.accounted,
      daily_limit_microusd: limits.dailyMicrousd,
      monthly_limit_microusd: limits.monthlyMicrousd,
      unresolved_slots: totals.unresolved,
      max_concurrent: limits.maxConcurrent,
    };
  }
  async reserve(
    principal: string,
    id: string,
    fingerprint: string,
    hash: string,
    profile: string,
    amount: number,
    limits: Limits,
    now = new Date(),
    initialMetadata?: Record<string, unknown>,
  ) {
    const reservation = await this.reserveAll(
      principal,
      [{ id, fingerprint, hash, profile, amount, metadata: initialMetadata }],
      limits,
      now,
    );
    if (reservation.status === "acquired")
      return { status: "acquired" as const, row: reservation.rows[0]! };
    if (reservation.status === "existing")
      return { status: "existing" as const, row: reservation.rows[0]! };
    return { status: reservation.status };
  }

  async reserveAll(
    principal: string,
    requests: readonly Reservation[],
    limits: Limits,
    now = new Date(),
  ) {
    const cycle = await this.monthlyCycle();
    const claim = crypto.randomUUID();
    const date = now.toISOString();
    const day = date.slice(0, 10);
    const month = monthlyBudgetPeriod(now, cycle).key;
    const total = requests.reduce((sum, request) => sum + request.amount, 0);
    const cycleColumn = cycle ? ",monthly_cycle_day" : "";
    const cycleValue = cycle ? ",?" : "";
    const hasBackground = requests.some(({ backgroundParams }) => backgroundParams !== undefined);
    const backgroundColumn = hasBackground ? ",background_params" : "";
    const backgroundPlaceholder = hasBackground ? ",?" : "";
    let scheduleChanged = false;
    let inserted: LedgerRow[] = [];
    try {
      // All checks and writes share a SQLite statement. A competing write
      // cannot admit one member or make the group exceed deployment-wide caps.
      const insert = await this.db
        .prepare(
          `WITH incoming(id, fingerprint, hash, profile, amount, metadata${backgroundColumn}) AS
              (VALUES ${requests.map(() => `(?,?,?,?,?,?${backgroundPlaceholder})`).join(",")})
            INSERT INTO requests
              (principal,request_id,fingerprint,input_sha256,profile,claim,created_at,day,month,state,reserved_microusd,charged_microusd,metadata${cycleColumn}${backgroundColumn})
            SELECT ?,id,fingerprint,hash,profile,?,?,?,?, 'reserved',amount,amount,metadata${cycleValue}${backgroundColumn}
            FROM incoming
            WHERE NOT EXISTS (SELECT 1 FROM requests WHERE principal=? AND request_id IN (SELECT id FROM incoming))
            AND (? = 0 OR (SELECT MAX(amount) FROM incoming) <= ?)
            AND (? = 0 OR COALESCE((SELECT SUM(charged_microusd) FROM requests WHERE day=?),0)+? <= ?)
            AND COALESCE((SELECT SUM(charged_microusd) FROM requests WHERE month=?),0)+? <= ?
            AND (SELECT COUNT(*) FROM requests WHERE state IN ('reserved','unknown'))+? <= ?
            AND (? = 0 OR (SELECT COUNT(*) FROM requests WHERE day=?)+? <= ?)
            RETURNING *`,
        )
        .bind(
          ...requests.flatMap((request) => [
            request.id,
            request.fingerprint,
            request.hash,
            request.profile,
            request.amount,
            request.metadata ? JSON.stringify(request.metadata) : null,
            ...(hasBackground ? [request.backgroundParams ?? null] : []),
          ]),
          principal,
          claim,
          date,
          day,
          month,
          ...(cycle ? [cycle.start_day] : []),
          principal,
          limits.requestMicrousd,
          limits.requestMicrousd,
          limits.dailyMicrousd,
          day,
          total,
          limits.dailyMicrousd,
          month,
          total,
          limits.monthlyMicrousd,
          requests.length,
          limits.maxConcurrent,
          limits.dailyRequests,
          day,
          requests.length,
          limits.dailyRequests,
        )
        .all<LedgerRow>();
      if (!insert.success) throw Error("RESERVATION_UNAVAILABLE");
      inserted = insert.results;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("budget_schedule_changed")
      ) {
        scheduleChanged = true;
      } else {
        // A failed response may follow a committed write. Recover only after
        // reading the complete ordered claim made by this invocation.
        const recovered = await this.findReservations(
          principal,
          requests,
        ).catch(() => {
          throw error;
        });
        if (!recovered) throw error;
        if (
          recovered.status === "existing" &&
          recovered.rows.every(
            (row) => row.claim === claim && row.state === "reserved",
          )
        )
          return { status: "acquired" as const, rows: recovered.rows };
        return recovered;
      }
    }
    if (inserted.length) {
      const byId = new Map(inserted.map((row) => [row.request_id, row]));
      if (
        byId.size !== requests.length ||
        inserted.length !== requests.length ||
        requests.some(({ id }) => byId.get(id)?.claim !== claim)
      )
        throw Error("RESERVATION_INCOMPLETE");
      return {
        status: "acquired" as const,
        rows: requests.map(({ id }) => byId.get(id)!),
      };
    }
    const existing = await this.findReservations(principal, requests);
    return (
      existing ?? {
        status: scheduleChanged
          ? ("budget_schedule_changed" as const)
          : ("limit_exceeded" as const),
      }
    );
  }

  async findReservations(
    principal: string,
    requests: readonly Pick<Reservation, "id" | "fingerprint">[],
  ) {
    const found = await this.db
      .prepare(
        `SELECT * FROM requests WHERE principal=? AND request_id IN (${requests.map(() => "?").join(",")})`,
      )
      .bind(principal, ...requests.map(({ id }) => id))
      .all<LedgerRow>();
    if (!found.success) throw Error("RESERVATION_UNAVAILABLE");
    if (!found.results.length) return undefined;
    const byId = new Map(found.results.map((row) => [row.request_id, row]));
    const rows: LedgerRow[] = [];
    for (const request of requests) {
      const row = byId.get(request.id);
      if (!row || row.fingerprint !== request.fingerprint)
        return { status: "conflict" as const };
      rows.push(row);
    }
    return { status: "existing" as const, rows };
  }
  async finish(
    principal: string,
    id: string,
    claim: string,
    state: string,
    cost: number | undefined,
    metadata: object,
  ) {
    // Uncertain execution keeps the reservation. Gemini also records verified overages.
    await this.db
      .prepare(
        `UPDATE requests SET state=?,charged_microusd=CASE WHEN ? THEN
          MAX(reserved_microusd,COALESCE(?,0)) ELSE COALESCE(?,reserved_microusd) END,metadata=?
   WHERE principal=? AND request_id=? AND claim=? AND state='reserved'`,
      )
      .bind(
        state,
        state === "unknown" ? 1 : 0,
        "requested_provider" in metadata &&
          metadata.requested_provider === "gemini"
          ? (cost ?? null)
          : null,
        cost ?? null,
        JSON.stringify(metadata),
        principal,
        id,
        claim,
      )
      .run();
  }

  async attachBackgroundInteraction(row: LedgerRow, interaction: string) {
    return this.db.prepare(
      `UPDATE requests SET background_interaction_id=?
       WHERE principal=? AND request_id=? AND claim=? AND state='reserved'
         AND background_params IS NOT NULL AND background_interaction_id IS NULL
       RETURNING *`,
    ).bind(interaction, row.principal, row.request_id, row.claim).first<LedgerRow>();
  }

  async finishBackground(row: LedgerRow, state: string, cost: number | undefined, info: object) {
    return this.db.prepare(
      `UPDATE requests SET state=?, charged_microusd=CASE WHEN ?='unknown'
       THEN MAX(reserved_microusd,charged_microusd,COALESCE(?,0))
       ELSE COALESCE(?,reserved_microusd) END,
       metadata=?
       WHERE principal=? AND request_id=? AND claim=? AND state=? AND state IN ('reserved','unknown')
         AND background_params IS NOT NULL AND background_interaction_id IS ?
         AND background_deleted_at IS NULL AND charged_microusd=?
       RETURNING *`,
    ).bind(
      state, state, cost ?? null, cost ?? null, JSON.stringify(info),
      row.principal, row.request_id, row.claim, row.state, row.background_interaction_id ?? null,
      row.charged_microusd,
    ).first<LedgerRow>();
  }

  async markBackgroundDeleted(row: LedgerRow) {
    return this.db.prepare(
      `UPDATE requests SET background_deleted_at=?
       WHERE principal=? AND request_id=? AND claim=?
         AND background_interaction_id=? AND background_deleted_at IS NULL
       RETURNING *`,
    ).bind(
      new Date().toISOString(), row.principal, row.request_id, row.claim,
      row.background_interaction_id!,
    ).first<LedgerRow>();
  }
}
