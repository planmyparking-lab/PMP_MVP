// SYNC-03: local, read-only mirrors of the cloud config tables and open_sessions (packages/sync-rules/src/pull.ts
// is the only thing that writes them, from what a sync pulled). The gate app never writes these tables directly --
// the data layer in member-01-afzal.md's SYNC-03 spec exposes no write path for them. Each row is validated on
// arrival the same way an uploaded event is validated before it leaves (contracts' parseEvent): a malformed row
// from the server is refused outright, never applied partially.
import { z } from "zod";

/** An `updated_at` value, as `stableCursor()` (pull.ts) and the cursor comparison on the server both need it:
 * parseable by `Date.parse()`, never an arbitrary string. Without this a row with `updated_at: "garbage"` would
 * pass `z.string()` and then make `Date.parse(row.updated_at) > floorMs` evaluate to `false` (NaN compares false
 * against anything), which `stableCursor()` reads as "old enough" -- silently storing an unparseable value as the
 * next cursor, then sending it back to the server on the next sync (Akanksha's review on #96). Rejected here, at
 * the schema boundary, so an invalid row never reaches `stableCursor()` at all. */
const Timestamp = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), { message: "must be a parseable timestamp" });

export const FacilityRow = z.object({
  id: z.string(),
  org_id: z.string(),
  name: z.string(),
  timezone: z.string(),
  slot_count: z.number().int().nonnegative(),
  updated_at: Timestamp,
});
export type FacilityRow = z.infer<typeof FacilityRow>;

export const ZoneRow = z.object({
  id: z.string(),
  facility_id: z.string(),
  name: z.string(),
  capacity: z.number().int().nonnegative(),
  vehicle_class: z.string(),
  updated_at: Timestamp,
});
export type ZoneRow = z.infer<typeof ZoneRow>;

export const TariffRow = z.object({
  id: z.string(),
  facility_id: z.string(),
  vehicle_class: z.string(),
  // Shape owned by packages/domain (fare.ts), not validated here -- 0001_org_facility_zone_tariff_pass.sql's own
  // comment on this column says the same about the stored JSON.
  rule_json: z.unknown(),
  effective_from: z.string(),
  updated_at: Timestamp,
});
export type TariffRow = z.infer<typeof TariffRow>;

export const PassRow = z.object({
  id: z.string(),
  facility_id: z.string(),
  vehicle_no: z.string(),
  valid_to: z.string(),
  dues: z.number().int().nonnegative(), // integer paise
  updated_at: Timestamp,
});
export type PassRow = z.infer<typeof PassRow>;

// staff_for_device (IC-06), never the base staff table: pin_hash/pin_salt are opaque to this package, read only by
// the gate app's pinAuth. A deactivation updates the row's own updated_at (migration 0019's trigger), so a later
// cursor pull sees it with active: false (OQ-76, resolved) -- pinAuth already fails closed on that field.
export const StaffRow = z.object({
  id: z.string(),
  name: z.string(),
  pin_hash: z.string(),
  pin_salt: z.string(),
  active: z.boolean(),
  updated_at: Timestamp,
});
export type StaffRow = z.infer<typeof StaffRow>;

// open_sessions (0005_open_sessions.sql): no updated_at column -- a row is inserted on ENTRY and deleted on its
// matching EXIT, so a row is never updated in place and a cursor on it would never advance. pull.ts therefore pulls
// this table in full per facility, not cursored like the rows above.
export const OpenSessionConfigRow = z.object({
  session_id: z.string(),
  facility_id: z.string(),
  entry_event_id: z.string(),
  zone_id: z.string(),
  vehicle_class: z.string(),
  short_code: z.string().nullable(),
  vehicle_no: z.string().nullable(),
  pass_id: z.string().nullable(),
  entry_time: z.string(),
});
export type OpenSessionConfigRow = z.infer<typeof OpenSessionConfigRow>;

/** The five tables SYNC-03 cursors by updated_at (migration 0019_sync_config_cursors.sql). open_sessions is
 * deliberately not one of these (see the comment on OpenSessionConfigRow above). */
export const CONFIG_TABLES = ["facilities", "zones", "tariffs", "passes", "staff"] as const;
export type ConfigTable = (typeof CONFIG_TABLES)[number];

export interface RowIssue {
  /** Index of the offending row within the batch, then the Zod path inside that row. */
  path: PropertyKey[];
  message: string;
}

export type RowsResult<T> = { ok: true; value: T[] } | { ok: false; issues: RowIssue[] };

function parseRows<T>(schema: z.ZodType<T>, rows: unknown): RowsResult<T> {
  if (!Array.isArray(rows)) {
    return { ok: false, issues: [{ path: [], message: "expected an array of rows" }] };
  }
  const value: T[] = [];
  const issues: RowIssue[] = [];
  rows.forEach((row, i) => {
    const r = schema.safeParse(row);
    if (r.success) value.push(r.data);
    else
      for (const issue of r.error.issues)
        issues.push({ path: [i, ...issue.path], message: issue.message });
  });
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value };
}

export const parseFacilities = (rows: unknown): RowsResult<FacilityRow> =>
  parseRows(FacilityRow, rows);
export const parseZones = (rows: unknown): RowsResult<ZoneRow> => parseRows(ZoneRow, rows);
export const parseTariffs = (rows: unknown): RowsResult<TariffRow> => parseRows(TariffRow, rows);
export const parsePasses = (rows: unknown): RowsResult<PassRow> => parseRows(PassRow, rows);
export const parseStaff = (rows: unknown): RowsResult<StaffRow> => parseRows(StaffRow, rows);
export const parseOpenSessions = (rows: unknown): RowsResult<OpenSessionConfigRow> =>
  parseRows(OpenSessionConfigRow, rows);

/** One parser per cursored config table, keyed the same way CONFIG_TABLES names them -- pull.ts's only use of this
 * module beyond the individual parse functions above. */
export const CONFIG_PARSERS: {
  [K in ConfigTable]: (rows: unknown) => RowsResult<unknown>;
} = {
  facilities: parseFacilities,
  zones: parseZones,
  tariffs: parseTariffs,
  passes: parsePasses,
  staff: parseStaff,
};
