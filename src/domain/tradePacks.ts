/**
 * Modular Trade Packs Domain Model, Parsers, Validators & Calculators.
 *
 * Stored cleanly in `jobs.trade_meta_json` and dynamically rendered in
 * Job Workspace & `/src/pdf/generator.ts` based on `business_profile.trade_pack`.
 *
 * Strict Rules:
 * - Zero Expo or React Native imports (100% pure TypeScript for Node/Jest).
 * - All monetary values (`price_cents`, `base_rate_cents`, `allowances_cents`) use exact integer cents.
 * - Strips ASCII control characters and Unicode bidi-override spoofing markers.
 */

import { MAX_LENGTHS, parseDollarsToCents, type ValidationResult } from './validation';

export const TRADE_PACK_MAX_LENGTHS = {
  REGO: 16,
  MAKE_MODEL: 80,
  ODOMETER: 12,
  ADVISORY_NOTES: 1500,
  AUTH_DESCRIPTION: 140,
  AUTH_METHOD: 40,
  SWITCHBOARD_CIRCUIT_ID: 80,
  COMPLIANCE_READING: 24,
  PO_NUMBER: 40,
  SITE_REF: 80,
  ALLOWANCE_LABEL: 80,
  SUPERVISOR_NAME: 80,
  SUPERVISOR_ROLE: 60,
  EQUIPMENT_UNIT: 80,
  SHIFT_TIME: 16,
  SIGNER_NAME: 80,
} as const;

export const MECHANIC_APPROVAL_METHODS = [
  'SMS',
  'Phone Call',
  'In Person',
  'Signed Quote',
  'Email',
] as const;

export type MechanicApprovalMethod = (typeof MECHANIC_APPROVAL_METHODS)[number];

export interface MechanicWorkAuthorisation {
  readonly id: string;
  readonly description: string;
  readonly price_cents: number;
  readonly approved_method: string;
  readonly approved_at: string;
}

export interface MechanicTradeMeta {
  readonly rego: string;
  readonly make_model: string;
  readonly odometer_in: string;
  readonly odometer_out: string;
  readonly advisory_notes: string;
  readonly additional_work: readonly MechanicWorkAuthorisation[];
}

export interface SparkyComplianceReading {
  readonly id: string;
  readonly switchboard_circuit_id: string;
  readonly insulation_resistance_mohm: string;
  readonly earth_continuity_ohm: string;
  readonly rcd_trip_time_ms: string;
  readonly recorded_at: string;
}

export interface SparkyTradeMeta {
  readonly switchboard_circuit_id: string;
  readonly insulation_resistance_mohm: string;
  readonly earth_continuity_ohm: string;
  readonly rcd_trip_time_ms: string;
  readonly include_on_pdf: boolean;
  readonly compliance_log: readonly SparkyComplianceReading[];
}

export type RiggerRateMode = 'hourly' | 'day';

export interface RiggerShiftConfig {
  readonly rate_mode: RiggerRateMode;
  readonly base_rate_cents: number;
  readonly ordinary_qty: number;
  readonly overtime_1_5x_qty: number;
  readonly overtime_2x_qty: number;
  readonly allowances_cents: number;
  readonly allowance_label: string;
}

export interface RiggerTradeMeta {
  readonly po_number: string;
  readonly site_ref: string;
  readonly shift: RiggerShiftConfig;
  readonly include_timesheet_page: boolean;
  readonly supervisor_name: string;
  readonly supervisor_role: string;
  readonly equipment_unit: string;
  readonly shift_start: string;
  readonly shift_finish: string;
  readonly supervisor_signature_path: string | null;
  readonly supervisor_signed_at: string | null;
}

export interface QuoteApprovalMeta {
  readonly signer_name: string;
  readonly signature_path: string;
  readonly signed_at: string;
}

export interface JobTradeMeta {
  readonly mechanic?: MechanicTradeMeta;
  readonly sparky?: SparkyTradeMeta;
  readonly rigger?: RiggerTradeMeta;
  readonly quote_approval?: QuoteApprovalMeta;
}

export interface RiggerShiftBreakdown {
  readonly rate_mode: RiggerRateMode;
  readonly unit_label: 'hr' | 'day';
  readonly ordinary_qty: number;
  readonly ordinary_unit_cents: number;
  readonly ordinary_total_cents: number;
  readonly overtime_1_5x_qty: number;
  readonly overtime_1_5x_unit_cents: number;
  readonly overtime_1_5x_total_cents: number;
  readonly overtime_2x_qty: number;
  readonly overtime_2x_unit_cents: number;
  readonly overtime_2x_total_cents: number;
  readonly allowances_cents: number;
  readonly allowance_label: string;
  readonly shift_total_cents: number;
}

function cleanSingleLine(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanMultiline(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLen);
}

function cleanNonNegativeIntCents(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    return 0;
  }
  return Math.min(raw, 99_999_999);
}

function cleanNonNegativeQty(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.min(Math.round(raw * 10000) / 10000, 99_999);
}

function divRoundHalfUpBigInt(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n || numerator < 0n) {
    return 0;
  }
  const rounded = (numerator * 2n + denominator) / (2n * denominator);
  const asNum = Number(rounded);
  if (!Number.isSafeInteger(asNum)) {
    throw new RangeError('Shift calculation overflowed Number.MAX_SAFE_INTEGER.');
  }
  return asNum;
}

function parseQtyRational(qty: number): { num: bigint; den: bigint } {
  if (!Number.isFinite(qty) || qty <= 0) {
    return { num: 0n, den: 1n };
  }
  const normalized = Number.isInteger(qty)
    ? String(qty)
    : qty.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  const parts = normalized.split('.');
  const whole = parts[0] ?? '0';
  const frac = parts[1] ?? '';
  return {
    num: BigInt(whole + frac),
    den: 10n ** BigInt(frac.length),
  };
}

export function createEmptyMechanicMeta(): MechanicTradeMeta {
  return {
    rego: '',
    make_model: '',
    odometer_in: '',
    odometer_out: '',
    advisory_notes: '',
    additional_work: [],
  };
}

export function createEmptySparkyMeta(): SparkyTradeMeta {
  return {
    switchboard_circuit_id: '',
    insulation_resistance_mohm: '',
    earth_continuity_ohm: '',
    rcd_trip_time_ms: '',
    include_on_pdf: true,
    compliance_log: [],
  };
}

export function createEmptyRiggerMeta(): RiggerTradeMeta {
  return {
    po_number: '',
    site_ref: '',
    shift: {
      rate_mode: 'hourly',
      base_rate_cents: 0,
      ordinary_qty: 0,
      overtime_1_5x_qty: 0,
      overtime_2x_qty: 0,
      allowances_cents: 0,
      allowance_label: '',
    },
    include_timesheet_page: false,
    supervisor_name: '',
    supervisor_role: '',
    equipment_unit: '',
    shift_start: '',
    shift_finish: '',
    supervisor_signature_path: null,
    supervisor_signed_at: null,
  };
}

function sanitizeMechanicMeta(raw: unknown): MechanicTradeMeta | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawAuths = Array.isArray(obj.additional_work) ? obj.additional_work : [];
  const additional_work: MechanicWorkAuthorisation[] = [];

  for (const item of rawAuths) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const id = cleanSingleLine(entry.id, 128);
    const description = cleanSingleLine(entry.description, 500);
    const approved_method = cleanSingleLine(entry.approved_method, 200);
    const approved_at = cleanSingleLine(entry.approved_at, 120);
    const price_cents = cleanNonNegativeIntCents(entry.price_cents);
    if (id.length > 0 && description.length > 0) {
      additional_work.push({
        id,
        description,
        price_cents,
        approved_method: approved_method || 'In Person',
        approved_at,
      });
    }
  }

  return {
    rego: cleanSingleLine(obj.rego, 200),
    make_model: cleanSingleLine(obj.make_model, 300),
    odometer_in: cleanSingleLine(obj.odometer_in, 200),
    odometer_out: cleanSingleLine(obj.odometer_out, 200),
    advisory_notes: cleanMultiline(obj.advisory_notes, 4000),
    additional_work,
  };
}

function sanitizeSparkyMeta(raw: unknown): SparkyTradeMeta | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawLog = Array.isArray(obj.compliance_log) ? obj.compliance_log : [];
  const compliance_log: SparkyComplianceReading[] = [];

  for (const item of rawLog) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const id = cleanSingleLine(entry.id, 128);
    const switchboard_circuit_id = cleanSingleLine(
      entry.switchboard_circuit_id,
      300
    );
    const insulation_resistance_mohm = cleanSingleLine(
      entry.insulation_resistance_mohm,
      200
    );
    const earth_continuity_ohm = cleanSingleLine(
      entry.earth_continuity_ohm,
      200
    );
    const rcd_trip_time_ms = cleanSingleLine(entry.rcd_trip_time_ms, 200);
    const recorded_at = cleanSingleLine(entry.recorded_at, 120);
    if (
      id.length > 0 &&
      (switchboard_circuit_id.length > 0 ||
        insulation_resistance_mohm.length > 0 ||
        earth_continuity_ohm.length > 0 ||
        rcd_trip_time_ms.length > 0)
    ) {
      compliance_log.push({
        id,
        switchboard_circuit_id,
        insulation_resistance_mohm,
        earth_continuity_ohm,
        rcd_trip_time_ms,
        recorded_at,
      });
    }
  }

  return {
    switchboard_circuit_id: cleanSingleLine(obj.switchboard_circuit_id, 300),
    insulation_resistance_mohm: cleanSingleLine(
      obj.insulation_resistance_mohm,
      200
    ),
    earth_continuity_ohm: cleanSingleLine(obj.earth_continuity_ohm, 200),
    rcd_trip_time_ms: cleanSingleLine(obj.rcd_trip_time_ms, 200),
    include_on_pdf: typeof obj.include_on_pdf === 'boolean' ? obj.include_on_pdf : true,
    compliance_log,
  };
}

function sanitizeRiggerMeta(raw: unknown): RiggerTradeMeta | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rawShift =
    typeof obj.shift === 'object' && obj.shift !== null
      ? (obj.shift as Record<string, unknown>)
      : {};

  const rate_mode: RiggerRateMode =
    rawShift.rate_mode === 'day' ? 'day' : 'hourly';

  const sigPath =
    typeof obj.supervisor_signature_path === 'string' &&
    obj.supervisor_signature_path.trim().length > 0
      ? obj.supervisor_signature_path.trim()
      : null;

  const signedAt =
    typeof obj.supervisor_signed_at === 'string' &&
    obj.supervisor_signed_at.trim().length > 0
      ? cleanSingleLine(obj.supervisor_signed_at, 120)
      : null;

  return {
    po_number: cleanSingleLine(obj.po_number, 300),
    site_ref: cleanSingleLine(obj.site_ref, 300),
    shift: {
      rate_mode,
      base_rate_cents: cleanNonNegativeIntCents(rawShift.base_rate_cents),
      ordinary_qty: cleanNonNegativeQty(rawShift.ordinary_qty),
      overtime_1_5x_qty: cleanNonNegativeQty(rawShift.overtime_1_5x_qty),
      overtime_2x_qty: cleanNonNegativeQty(rawShift.overtime_2x_qty),
      allowances_cents: cleanNonNegativeIntCents(rawShift.allowances_cents),
      allowance_label: cleanSingleLine(rawShift.allowance_label, 300),
    },
    include_timesheet_page:
      typeof obj.include_timesheet_page === 'boolean'
        ? obj.include_timesheet_page
        : false,
    supervisor_name: cleanSingleLine(obj.supervisor_name, 300),
    supervisor_role: cleanSingleLine(obj.supervisor_role, 300),
    equipment_unit: cleanSingleLine(obj.equipment_unit, 300),
    shift_start: cleanSingleLine(obj.shift_start, 120),
    shift_finish: cleanSingleLine(obj.shift_finish, 120),
    supervisor_signature_path: sigPath,
    supervisor_signed_at: signedAt,
  };
}

function sanitizeQuoteApprovalMeta(raw: unknown): QuoteApprovalMeta | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const signature_path =
    typeof obj.signature_path === 'string' ? obj.signature_path.trim() : '';
  const signed_at = cleanSingleLine(obj.signed_at, 120);
  if (signature_path.length === 0) {
    return undefined;
  }
  return {
    signer_name: cleanSingleLine(obj.signer_name, 300),
    signature_path,
    signed_at,
  };
}

/**
 * Safely parses `jobs.trade_meta_json` into a clean `JobTradeMeta` structure.
 * Never throws on malformed or null JSON.
 */
export function parseJobTradeMeta(tradeMetaJson: string | null | undefined): JobTradeMeta {
  if (!tradeMetaJson || tradeMetaJson.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(tradeMetaJson);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    const mechanic = sanitizeMechanicMeta(obj.mechanic);
    const sparky = sanitizeSparkyMeta(obj.sparky);
    const rigger = sanitizeRiggerMeta(obj.rigger);
    const quote_approval = sanitizeQuoteApprovalMeta(obj.quote_approval);

    const result: JobTradeMeta = {
      ...(mechanic !== undefined ? { mechanic } : {}),
      ...(sparky !== undefined ? { sparky } : {}),
      ...(rigger !== undefined ? { rigger } : {}),
      ...(quote_approval !== undefined ? { quote_approval } : {}),
    };
    return result;
  } catch {
    return {};
  }
}

/**
 * Serializes `JobTradeMeta` into canonical JSON (or `null` if completely empty).
 */
export function serializeJobTradeMeta(meta: JobTradeMeta): string | null {
  const sanitized = parseJobTradeMeta(JSON.stringify(meta));
  if (Object.keys(sanitized).length === 0) {
    return null;
  }
  return JSON.stringify(sanitized);
}

/**
 * Validates a new Mechanic Additional Work Authorisation entry in integer cents.
 */
export function validateMechanicAuthorisationInput(input: {
  readonly id: string;
  readonly description: string;
  readonly priceDollarsInput: string;
  readonly approvedMethod: string;
  readonly approvedAtIso: string;
}): ValidationResult<MechanicWorkAuthorisation> {
  const errors: Record<string, string> = {};

  const description = cleanSingleLine(
    input.description,
    TRADE_PACK_MAX_LENGTHS.AUTH_DESCRIPTION + 10
  );
  if (description.length === 0) {
    errors.description = 'Enter the additional work item description.';
  } else if (description.length > TRADE_PACK_MAX_LENGTHS.AUTH_DESCRIPTION) {
    errors.description = `Description must be ${TRADE_PACK_MAX_LENGTHS.AUTH_DESCRIPTION} characters or fewer.`;
  }

  if (input.priceDollarsInput.trim().length > MAX_LENGTHS.LINE_ITEM_PRICE_INPUT) {
    errors.price = `Price must be ${MAX_LENGTHS.LINE_ITEM_PRICE_INPUT} characters or fewer.`;
  }
  const priceCents = parseDollarsToCents(input.priceDollarsInput);
  if (priceCents === null || priceCents <= 0) {
    errors.price = 'Enter a valid price greater than $0.00 (e.g. 185.00).';
  }

  const approvedMethod = cleanSingleLine(
    input.approvedMethod,
    TRADE_PACK_MAX_LENGTHS.AUTH_METHOD
  );
  if (approvedMethod.length === 0) {
    errors.approvedMethod = 'Select how the customer approved this work.';
  }

  if (Object.keys(errors).length > 0 || priceCents === null) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      id: cleanSingleLine(input.id, 64) || 'auth-item',
      description,
      price_cents: priceCents,
      approved_method: approvedMethod,
      approved_at: cleanSingleLine(input.approvedAtIso, 40),
    },
  };
}

/**
 * Validates a Sparky compliance test reading before appending to the job log.
 */
export function validateSparkyComplianceInput(input: {
  readonly id: string;
  readonly switchboardCircuitId: string;
  readonly insulationResistanceMohm: string;
  readonly earthContinuityOhm: string;
  readonly rcdTripTimeMs: string;
  readonly recordedAtIso: string;
}): ValidationResult<SparkyComplianceReading> {
  const errors: Record<string, string> = {};

  const switchboardCircuitId = cleanSingleLine(
    input.switchboardCircuitId,
    TRADE_PACK_MAX_LENGTHS.SWITCHBOARD_CIRCUIT_ID + 5
  );
  const ir = cleanSingleLine(
    input.insulationResistanceMohm,
    TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING + 5
  );
  const earth = cleanSingleLine(
    input.earthContinuityOhm,
    TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING + 5
  );
  const rcd = cleanSingleLine(
    input.rcdTripTimeMs,
    TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING + 5
  );

  if (switchboardCircuitId.length === 0) {
    errors.switchboardCircuitId = 'Enter Switchboard / Circuit ID (e.g. MSB-1 / C3 Power).';
  } else if (
    switchboardCircuitId.length > TRADE_PACK_MAX_LENGTHS.SWITCHBOARD_CIRCUIT_ID
  ) {
    errors.switchboardCircuitId = `Max ${TRADE_PACK_MAX_LENGTHS.SWITCHBOARD_CIRCUIT_ID} characters.`;
  }

  if (ir.length === 0 && earth.length === 0 && rcd.length === 0) {
    errors.readings =
      'Enter at least one compliance test reading (Insulation MΩ, Earth Ω, or RCD ms).';
  }

  const metricRegex = /^[<>≤≥~]?\s*\d{1,6}(?:\.\d{1,3})?$/;
  if (ir.length > 0 && !metricRegex.test(ir)) {
    errors.insulationResistance = 'Enter a numeric MΩ value (e.g. >200 or 150).';
  }
  if (earth.length > 0 && !metricRegex.test(earth)) {
    errors.earthContinuity = 'Enter a numeric Ω value (e.g. 0.28).';
  }
  if (rcd.length > 0 && !metricRegex.test(rcd)) {
    errors.rcdTripTime = 'Enter RCD trip time in ms (e.g. 18).';
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      id: cleanSingleLine(input.id, 64) || 'sparky-test',
      switchboard_circuit_id: switchboardCircuitId,
      insulation_resistance_mohm: ir,
      earth_continuity_ohm: earth,
      rcd_trip_time_ms: rcd,
      recorded_at: cleanSingleLine(input.recordedAtIso, 40),
    },
  };
}

/**
 * Exact BigInt half-up Shift & Rate calculator for Rigger / Plant jobs.
 * Computes Ordinary (1x), Overtime (1.5x), Double Time (2x), and Allowances in integer cents.
 */
export function calculateRiggerShiftBreakdown(
  shift: RiggerShiftConfig
): RiggerShiftBreakdown {
  const baseCents = cleanNonNegativeIntCents(shift.base_rate_cents);
  const allowancesCents = cleanNonNegativeIntCents(shift.allowances_cents);
  const ordQty = cleanNonNegativeQty(shift.ordinary_qty);
  const ot15Qty = cleanNonNegativeQty(shift.overtime_1_5x_qty);
  const ot2Qty = cleanNonNegativeQty(shift.overtime_2x_qty);

  // 1.5x and 2x unit rates in integer cents (commercial half-up rounding)
  const ot15UnitCents = divRoundHalfUpBigInt(BigInt(baseCents) * 3n, 2n);
  const ot2UnitCents = baseCents * 2;

  const ordRat = parseQtyRational(ordQty);
  const ot15Rat = parseQtyRational(ot15Qty);
  const ot2Rat = parseQtyRational(ot2Qty);

  const ordinary_total_cents = divRoundHalfUpBigInt(
    BigInt(baseCents) * ordRat.num,
    ordRat.den
  );
  const overtime_1_5x_total_cents = divRoundHalfUpBigInt(
    BigInt(ot15UnitCents) * ot15Rat.num,
    ot15Rat.den
  );
  const overtime_2x_total_cents = divRoundHalfUpBigInt(
    BigInt(ot2UnitCents) * ot2Rat.num,
    ot2Rat.den
  );

  const shift_total_cents =
    ordinary_total_cents +
    overtime_1_5x_total_cents +
    overtime_2x_total_cents +
    allowancesCents;

  return {
    rate_mode: shift.rate_mode,
    unit_label: shift.rate_mode === 'day' ? 'day' : 'hr',
    ordinary_qty: ordQty,
    ordinary_unit_cents: baseCents,
    ordinary_total_cents,
    overtime_1_5x_qty: ot15Qty,
    overtime_1_5x_unit_cents: ot15UnitCents,
    overtime_1_5x_total_cents,
    overtime_2x_qty: ot2Qty,
    overtime_2x_unit_cents: ot2UnitCents,
    overtime_2x_total_cents,
    allowances_cents: allowancesCents,
    allowance_label: cleanSingleLine(
      shift.allowance_label,
      TRADE_PACK_MAX_LENGTHS.ALLOWANCE_LABEL
    ),
    shift_total_cents,
  };
}

export interface RiggerShiftLineCandidate {
  readonly type: 'labour' | 'allowance';
  readonly description: string;
  readonly qty: number;
  readonly unit_price_cents: number;
}

/**
 * Converts a Rigger / Plant Shift & Rate configuration into billable line item candidates.
 */
export function buildRiggerShiftLineCandidates(
  shift: RiggerShiftConfig,
  equipmentUnit?: string
): RiggerShiftLineCandidate[] {
  const breakdown = calculateRiggerShiftBreakdown(shift);
  const prefix =
    equipmentUnit && equipmentUnit.trim().length > 0
      ? `${cleanSingleLine(equipmentUnit, 40)} — `
      : '';
  const unitText = breakdown.rate_mode === 'day' ? 'Day Shift' : 'Standard Rate';
  const otUnitSuffix = breakdown.rate_mode === 'day' ? 'days' : 'hrs';

  const lines: RiggerShiftLineCandidate[] = [];

  if (breakdown.ordinary_qty > 0 && breakdown.ordinary_unit_cents > 0) {
    lines.push({
      type: 'labour',
      description: `${prefix}${unitText} (1x)`.slice(
        0,
        MAX_LENGTHS.LINE_ITEM_DESCRIPTION
      ),
      qty: breakdown.ordinary_qty,
      unit_price_cents: breakdown.ordinary_unit_cents,
    });
  }

  if (
    breakdown.overtime_1_5x_qty > 0 &&
    breakdown.overtime_1_5x_unit_cents > 0
  ) {
    lines.push({
      type: 'labour',
      description: `${prefix}Overtime 1.5x (${otUnitSuffix})`.slice(
        0,
        MAX_LENGTHS.LINE_ITEM_DESCRIPTION
      ),
      qty: breakdown.overtime_1_5x_qty,
      unit_price_cents: breakdown.overtime_1_5x_unit_cents,
    });
  }

  if (breakdown.overtime_2x_qty > 0 && breakdown.overtime_2x_unit_cents > 0) {
    lines.push({
      type: 'labour',
      description: `${prefix}Double Time 2x (${otUnitSuffix})`.slice(
        0,
        MAX_LENGTHS.LINE_ITEM_DESCRIPTION
      ),
      qty: breakdown.overtime_2x_qty,
      unit_price_cents: breakdown.overtime_2x_unit_cents,
    });
  }

  if (breakdown.allowances_cents > 0) {
    const label =
      breakdown.allowance_label.length > 0
        ? breakdown.allowance_label
        : 'Site / Travel / Crib Allowance';
    lines.push({
      type: 'allowance',
      description: label.slice(0, MAX_LENGTHS.LINE_ITEM_DESCRIPTION),
      qty: 1,
      unit_price_cents: breakdown.allowances_cents,
    });
  }

  return lines;
}
