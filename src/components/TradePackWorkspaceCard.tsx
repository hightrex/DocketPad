import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { TradePack } from '../db/types';
import {
  buildRiggerShiftLineCandidates,
  calculateRiggerShiftBreakdown,
  createEmptyMechanicMeta,
  createEmptyRiggerMeta,
  createEmptySparkyMeta,
  MECHANIC_APPROVAL_METHODS,
  TRADE_PACK_MAX_LENGTHS,
  validateMechanicAuthorisationInput,
  validateSparkyComplianceInput,
  type JobTradeMeta,
  type MechanicTradeMeta,
  type RiggerRateMode,
  type RiggerShiftLineCandidate,
  type RiggerTradeMeta,
  type SparkyTradeMeta,
} from '../domain/tradePacks';
import {
  formatCentsToDollars,
  MAX_LENGTHS,
  parseDollarsToCents,
} from '../domain/validation';
import { ERGONOMICS, FIELD_COLORS } from '../theme/tokens';
import { FieldButton } from './FieldButton';
import { FieldTextInput } from './FieldTextInput';
import { FieldToggleRow } from './FieldToggleRow';

export interface TradePackWorkspaceCardProps {
  readonly tradePack: TradePack;
  readonly tradeMeta: JobTradeMeta;
  readonly onChangeTradeMeta: (next: JobTradeMeta) => void;
  readonly onAddAuthorisedLineItem: (params: {
    readonly description: string;
    readonly priceCents: number;
  }) => Promise<void>;
  readonly onApplyRiggerShiftLines: (
    candidates: readonly RiggerShiftLineCandidate[]
  ) => Promise<void>;
  readonly onRequestSupervisorSignatureKiosk: () => void;
  readonly generateId: () => string;
}

function centsToInputDollars(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    return '';
  }
  const whole = Math.floor(cents / 100);
  const frac = String(cents % 100).padStart(2, '0');
  return `${whole}.${frac}`;
}

export function TradePackWorkspaceCard({
  tradePack,
  tradeMeta,
  onChangeTradeMeta,
  onAddAuthorisedLineItem,
  onApplyRiggerShiftLines,
  onRequestSupervisorSignatureKiosk,
  generateId,
}: TradePackWorkspaceCardProps): React.JSX.Element | null {
  // Mechanic local form state for Additional Work Authorisation
  const [authDesc, setAuthDesc] = useState('');
  const [authPriceInput, setAuthPriceInput] = useState('');
  const [authMethod, setAuthMethod] = useState<string>('SMS');
  const [authAlsoAddBillable, setAuthAlsoAddBillable] = useState(true);
  const [authErrors, setAuthErrors] = useState<Record<string, string>>({});
  const [busyAuth, setBusyAuth] = useState(false);

  // Sparky local form state for additional circuit log rows
  const [extraCircuitId, setExtraCircuitId] = useState('');
  const [extraIr, setExtraIr] = useState('');
  const [extraEarth, setExtraEarth] = useState('');
  const [extraRcd, setExtraRcd] = useState('');
  const [sparkyErrors, setSparkyErrors] = useState<Record<string, string>>({});

  // Rigger local text inputs synced to integer cents / quantities
  const riggerMeta: RiggerTradeMeta = useMemo(
    () => tradeMeta.rigger ?? createEmptyRiggerMeta(),
    [tradeMeta.rigger]
  );
  const [baseRateInput, setBaseRateInput] = useState(() =>
    centsToInputDollars(riggerMeta.shift.base_rate_cents)
  );
  const [ordinaryQtyInput, setOrdinaryQtyInput] = useState(() =>
    riggerMeta.shift.ordinary_qty > 0
      ? String(riggerMeta.shift.ordinary_qty)
      : ''
  );
  const [ot15QtyInput, setOt15QtyInput] = useState(() =>
    riggerMeta.shift.overtime_1_5x_qty > 0
      ? String(riggerMeta.shift.overtime_1_5x_qty)
      : ''
  );
  const [ot2QtyInput, setOt2QtyInput] = useState(() =>
    riggerMeta.shift.overtime_2x_qty > 0
      ? String(riggerMeta.shift.overtime_2x_qty)
      : ''
  );
  const [allowancesInput, setAllowancesInput] = useState(() =>
    centsToInputDollars(riggerMeta.shift.allowances_cents)
  );
  const [riggerErrors, setRiggerErrors] = useState<Record<string, string>>({});
  const [busyRiggerApply, setBusyRiggerApply] = useState(false);

  const parseSafeQty = (raw: string): number => {
    const trimmed = raw.trim();
    if (!/^\d{1,4}(?:\.\d{1,4})?$/.test(trimmed)) {
      return 0;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  useEffect(() => {
    const shift = riggerMeta.shift;
    setBaseRateInput((prev) =>
      (parseDollarsToCents(prev) ?? 0) === shift.base_rate_cents
        ? prev
        : centsToInputDollars(shift.base_rate_cents)
    );
    setOrdinaryQtyInput((prev) =>
      parseSafeQty(prev) === shift.ordinary_qty
        ? prev
        : shift.ordinary_qty > 0
          ? String(shift.ordinary_qty)
          : ''
    );
    setOt15QtyInput((prev) =>
      parseSafeQty(prev) === shift.overtime_1_5x_qty
        ? prev
        : shift.overtime_1_5x_qty > 0
          ? String(shift.overtime_1_5x_qty)
          : ''
    );
    setOt2QtyInput((prev) =>
      parseSafeQty(prev) === shift.overtime_2x_qty
        ? prev
        : shift.overtime_2x_qty > 0
          ? String(shift.overtime_2x_qty)
          : ''
    );
    setAllowancesInput((prev) =>
      (parseDollarsToCents(prev) ?? 0) === shift.allowances_cents
        ? prev
        : centsToInputDollars(shift.allowances_cents)
    );
  }, [
    riggerMeta.shift.base_rate_cents,
    riggerMeta.shift.ordinary_qty,
    riggerMeta.shift.overtime_1_5x_qty,
    riggerMeta.shift.overtime_2x_qty,
    riggerMeta.shift.allowances_cents,
  ]);

  if (tradePack === 'general') {
    return null;
  }

  // =========================================================================
  // 1. MECHANIC PACK
  // =========================================================================
  if (tradePack === 'mechanic') {
    const mech: MechanicTradeMeta =
      tradeMeta.mechanic ?? createEmptyMechanicMeta();

    const updateMechanic = (patch: Partial<MechanicTradeMeta>) => {
      onChangeTradeMeta({
        ...tradeMeta,
        mechanic: {
          ...mech,
          ...patch,
        },
      });
    };

    const handleAddAuthorisation = async () => {
      setAuthErrors({});
      const nowIso = new Date().toISOString();
      const validation = validateMechanicAuthorisationInput({
        id: generateId(),
        description: authDesc,
        priceDollarsInput: authPriceInput,
        approvedMethod: authMethod,
        approvedAtIso: nowIso,
      });

      if (!validation.ok) {
        setAuthErrors(validation.errors);
        return;
      }

      setBusyAuth(true);
      try {
        const nextList = [...mech.additional_work, validation.value];
        updateMechanic({ additional_work: nextList });
        const authSuffix = ` (Auth: ${validation.value.approved_method})`;
        const maxDescLen = Math.max(
          1,
          MAX_LENGTHS.LINE_ITEM_DESCRIPTION - authSuffix.length
        );
        if (authAlsoAddBillable) {
          await onAddAuthorisedLineItem({
            description: `${validation.value.description.slice(0, maxDescLen)}${authSuffix}`,
            priceCents: validation.value.price_cents,
          });
        }
        setAuthDesc('');
        setAuthPriceInput('');
      } finally {
        setBusyAuth(false);
      }
    };

    const handleRemoveAuth = (authId: string) => {
      updateMechanic({
        additional_work: mech.additional_work.filter((a) => a.id !== authId),
      });
    };

    return (
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>
          MECHANIC TRADE PACK • VEHICLE &amp; AUTHORISATIONS
        </Text>

        <View style={styles.twoCol}>
          <FieldTextInput
            label="Rego"
            value={mech.rego}
            onChangeText={(v) => updateMechanic({ rego: v.toUpperCase() })}
            maxLength={TRADE_PACK_MAX_LENGTHS.REGO}
            placeholder="1ABC234"
            autoCapitalize="characters"
            sensitive
            containerStyle={styles.half}
          />
          <FieldTextInput
            label="Make / Model"
            value={mech.make_model}
            onChangeText={(v) => updateMechanic({ make_model: v })}
            maxLength={TRADE_PACK_MAX_LENGTHS.MAKE_MODEL}
            placeholder="Toyota Hilux SR5"
            containerStyle={styles.half}
          />
        </View>

        <View style={styles.twoCol}>
          <FieldTextInput
            label="Odometer In (km)"
            value={mech.odometer_in}
            onChangeText={(v) => updateMechanic({ odometer_in: v })}
            maxLength={TRADE_PACK_MAX_LENGTHS.ODOMETER}
            placeholder="142500"
            keyboardType="number-pad"
            containerStyle={styles.half}
          />
          <FieldTextInput
            label="Odometer Out (km)"
            value={mech.odometer_out}
            onChangeText={(v) => updateMechanic({ odometer_out: v })}
            maxLength={TRADE_PACK_MAX_LENGTHS.ODOMETER}
            placeholder="142512"
            keyboardType="number-pad"
            containerStyle={styles.half}
          />
        </View>

        <FieldTextInput
          label="Advisory / Deferred Work Notes (Printed on PDF)"
          value={mech.advisory_notes}
          onChangeText={(v) => updateMechanic({ advisory_notes: v })}
          maxLength={TRADE_PACK_MAX_LENGTHS.ADVISORY_NOTES}
          multiline
          minInputHeight={96}
          placeholder="e.g. Rear brake pads at 3mm — recommend replacement within 5,000km."
          helperText="Highlighted in an Advisory / Deferred Notes box on the customer PDF."
        />

        <View style={styles.subSection}>
          <Text style={styles.subHeading}>
            ADDITIONAL WORK AUTHORISATION LOG ({mech.additional_work.length})
          </Text>

          {mech.additional_work.map((auth) => (
            <View key={auth.id} style={styles.logRow}>
              <View style={styles.flex}>
                <Text style={styles.logTitle}>{auth.description}</Text>
                <Text style={styles.logMeta}>
                  {formatCentsToDollars(auth.price_cents)} • {auth.approved_method} •{' '}
                  {auth.approved_at.replace('T', ' ').slice(0, 16)}
                </Text>
              </View>
              <FieldButton
                label="DEL"
                variant="danger"
                onPress={() => handleRemoveAuth(auth.id)}
                style={styles.smallDelBtn}
              />
            </View>
          ))}

          <FieldTextInput
            label="Additional Item Description"
            value={authDesc}
            onChangeText={setAuthDesc}
            maxLength={TRADE_PACK_MAX_LENGTHS.AUTH_DESCRIPTION}
            placeholder="e.g. Replace cracked radiator top hose + coolant"
            error={authErrors.description}
          />

          <FieldTextInput
            label="Authorised Price ($)"
            value={authPriceInput}
            onChangeText={setAuthPriceInput}
            maxLength={MAX_LENGTHS.LINE_ITEM_PRICE_INPUT}
            placeholder="185.00"
            keyboardType="decimal-pad"
            sensitive
            error={authErrors.price}
          />

          <Text style={styles.pillPrompt}>APPROVED BY METHOD:</Text>
          <View style={styles.pillRow}>
            {MECHANIC_APPROVAL_METHODS.map((method) => {
              const selected = authMethod === method;
              return (
                <Pressable
                  key={method}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setAuthMethod(method)}
                  style={[styles.pill, selected && styles.pillSelected]}
                >
                  <Text
                    style={[
                      styles.pillText,
                      selected && styles.pillTextSelected,
                    ]}
                  >
                    {method}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <FieldToggleRow
            label="Also Add to Billable Line Items"
            description="Automatically adds this authorised item to the invoice"
            value={authAlsoAddBillable}
            onValueChange={setAuthAlsoAddBillable}
            yesLabel="YES"
            noLabel="LOG ONLY"
          />

          <FieldButton
            label="+ LOG ADDITIONAL WORK AUTHORISATION"
            variant="outline"
            loading={busyAuth}
            onPress={handleAddAuthorisation}
          />
        </View>
      </View>
    );
  }

  // =========================================================================
  // 2. SPARKY PACK
  // =========================================================================
  if (tradePack === 'sparky') {
    const spk: SparkyTradeMeta = tradeMeta.sparky ?? createEmptySparkyMeta();

    const updateSparky = (patch: Partial<SparkyTradeMeta>) => {
      onChangeTradeMeta({
        ...tradeMeta,
        sparky: {
          ...spk,
          ...patch,
        },
      });
    };

    const handleLogCircuitReading = () => {
      setSparkyErrors({});
      const validation = validateSparkyComplianceInput({
        id: generateId(),
        switchboardCircuitId: extraCircuitId,
        insulationResistanceMohm: extraIr,
        earthContinuityOhm: extraEarth,
        rcdTripTimeMs: extraRcd,
        recordedAtIso: new Date().toISOString(),
      });
      if (!validation.ok) {
        setSparkyErrors(validation.errors);
        return;
      }
      updateSparky({
        compliance_log: [...spk.compliance_log, validation.value],
      });
      setExtraCircuitId('');
      setExtraIr('');
      setExtraEarth('');
      setExtraRcd('');
    };

    return (
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>
          SPARKY TRADE PACK • COMPLIANCE TEST READINGS
        </Text>

        <FieldTextInput
          label="Primary Switchboard / Circuit ID"
          value={spk.switchboard_circuit_id}
          onChangeText={(v) => updateSparky({ switchboard_circuit_id: v })}
          maxLength={TRADE_PACK_MAX_LENGTHS.SWITCHBOARD_CIRCUIT_ID}
          placeholder="e.g. MSB-1 / RCBO C4 Kitchen GPOs"
        />

        <View style={styles.twoCol}>
          <FieldTextInput
            label="Insulation Res. (MΩ)"
            value={spk.insulation_resistance_mohm}
            onChangeText={(v) =>
              updateSparky({ insulation_resistance_mohm: v })
            }
            maxLength={TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING}
            placeholder=">200"
            containerStyle={styles.half}
          />
          <FieldTextInput
            label="Earth Continuity (Ω)"
            value={spk.earth_continuity_ohm}
            onChangeText={(v) => updateSparky({ earth_continuity_ohm: v })}
            maxLength={TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING}
            placeholder="0.28"
            keyboardType="decimal-pad"
            containerStyle={styles.half}
          />
        </View>

        <FieldTextInput
          label="RCD Trip Time (ms)"
          value={spk.rcd_trip_time_ms}
          onChangeText={(v) => updateSparky({ rcd_trip_time_ms: v })}
          maxLength={TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING}
          placeholder="18"
          keyboardType="decimal-pad"
        />

        <FieldToggleRow
          label="Print Compliance Test Readings on PDF"
          description="Include Switchboard/Circuit ID & test values on Quote/Invoice PDF"
          value={spk.include_on_pdf}
          onValueChange={(val) => updateSparky({ include_on_pdf: val })}
          yesLabel="PRINT"
          noLabel="LOG ONLY"
        />

        <View style={styles.subSection}>
          <Text style={styles.subHeading}>
            ADDITIONAL CIRCUIT TEST LOG ({spk.compliance_log.length})
          </Text>
          {spk.compliance_log.map((row) => (
            <View key={row.id} style={styles.logRow}>
              <View style={styles.flex}>
                <Text style={styles.logTitle}>{row.switchboard_circuit_id}</Text>
                <Text style={styles.logMeta}>
                  IR: {row.insulation_resistance_mohm || '—'} MΩ • Earth:{' '}
                  {row.earth_continuity_ohm || '—'} Ω • RCD:{' '}
                  {row.rcd_trip_time_ms || '—'} ms
                </Text>
              </View>
              <FieldButton
                label="DEL"
                variant="danger"
                onPress={() =>
                  updateSparky({
                    compliance_log: spk.compliance_log.filter(
                      (r) => r.id !== row.id
                    ),
                  })
                }
                style={styles.smallDelBtn}
              />
            </View>
          ))}

          <FieldTextInput
            label="Additional Circuit ID"
            value={extraCircuitId}
            onChangeText={setExtraCircuitId}
            maxLength={TRADE_PACK_MAX_LENGTHS.SWITCHBOARD_CIRCUIT_ID}
            placeholder="e.g. Sub-board B / C2 Hot Water"
            error={sparkyErrors.switchboardCircuitId}
          />
          <View style={styles.twoCol}>
            <FieldTextInput
              label="IR (MΩ)"
              value={extraIr}
              onChangeText={setExtraIr}
              maxLength={TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING}
              placeholder=">200"
              error={sparkyErrors.insulationResistance}
              containerStyle={styles.half}
            />
            <FieldTextInput
              label="Earth (Ω)"
              value={extraEarth}
              onChangeText={setExtraEarth}
              maxLength={TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING}
              placeholder="0.35"
              keyboardType="decimal-pad"
              error={sparkyErrors.earthContinuity}
              containerStyle={styles.half}
            />
          </View>
          <FieldTextInput
            label="RCD Trip (ms)"
            value={extraRcd}
            onChangeText={setExtraRcd}
            maxLength={TRADE_PACK_MAX_LENGTHS.COMPLIANCE_READING}
            placeholder="21"
            keyboardType="decimal-pad"
            error={sparkyErrors.rcdTripTime ?? sparkyErrors.readings}
          />
          <FieldButton
            label="+ SAVE CIRCUIT TEST TO JOB LOG"
            variant="outline"
            onPress={handleLogCircuitReading}
          />
        </View>
      </View>
    );
  }

  // =========================================================================
  // 3. RIGGER / PLANT PACK
  // =========================================================================
  const updateRigger = (patch: Partial<RiggerTradeMeta>) => {
    onChangeTradeMeta({
      ...tradeMeta,
      rigger: {
        ...riggerMeta,
        ...patch,
      },
    });
  };

  const updateShift = (patch: Partial<RiggerTradeMeta['shift']>) => {
    updateRigger({
      shift: {
        ...riggerMeta.shift,
        ...patch,
      },
    });
  };

  const shiftBreakdown = calculateRiggerShiftBreakdown(riggerMeta.shift);
  const unitWord = riggerMeta.shift.rate_mode === 'day' ? 'Days' : 'Hours';
  const hasRiggerInputError = Object.values(riggerErrors).some(
    (msg) => msg.length > 0
  );

  const handleApplyShiftToBillable = async () => {
    const candidates = buildRiggerShiftLineCandidates(
      riggerMeta.shift,
      riggerMeta.equipment_unit
    );
    if (candidates.length === 0) {
      return;
    }
    setBusyRiggerApply(true);
    try {
      await onApplyRiggerShiftLines(candidates);
    } finally {
      setBusyRiggerApply(false);
    }
  };

  return (
    <View style={styles.card}>
      <Text style={styles.sectionTitle}>
        RIGGER / PLANT PACK • PO, SHIFT CALC &amp; TIMESHEET
      </Text>

      <View style={styles.twoCol}>
        <FieldTextInput
          label="PO Number (PDF Header)"
          value={riggerMeta.po_number}
          onChangeText={(v) => updateRigger({ po_number: v })}
          maxLength={TRADE_PACK_MAX_LENGTHS.PO_NUMBER}
          placeholder="PO-88412"
          autoCapitalize="characters"
          containerStyle={styles.half}
        />
        <FieldTextInput
          label="Site Ref / Docket #"
          value={riggerMeta.site_ref}
          onChangeText={(v) => updateRigger({ site_ref: v })}
          maxLength={TRADE_PACK_MAX_LENGTHS.SITE_REF}
          placeholder="Kwinana Shut Area 4"
          containerStyle={styles.half}
        />
      </View>

      <View style={styles.subSection}>
        <Text style={styles.subHeading}>SHIFT &amp; RATE CALCULATOR</Text>

        <View style={styles.pillRow}>
          {(
            [
              { key: 'hourly', label: 'HOURLY RATE' },
              { key: 'day', label: 'DAY RATE' },
            ] as const
          ).map((opt: { readonly key: RiggerRateMode; readonly label: string }) => {
            const selected = riggerMeta.shift.rate_mode === opt.key;
            return (
              <Pressable
                key={opt.key}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => updateShift({ rate_mode: opt.key })}
                style={[styles.modePill, selected && styles.pillSelected]}
              >
                <Text
                  style={[styles.pillText, selected && styles.pillTextSelected]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.twoCol}>
          <FieldTextInput
            label={
              riggerMeta.shift.rate_mode === 'day'
                ? 'Base Day Rate ($)'
                : 'Base Hourly Rate ($)'
            }
            value={baseRateInput}
            onChangeText={(v) => {
              setBaseRateInput(v);
              const trimmed = v.trim();
              if (trimmed.length === 0) {
                setRiggerErrors((e) => ({ ...e, baseRate: '' }));
                updateShift({ base_rate_cents: 0 });
                return;
              }
              const parsed = parseDollarsToCents(v);
              if (parsed === null) {
                setRiggerErrors((e) => ({
                  ...e,
                  baseRate: 'Enter a valid dollar amount (e.g. 115.00).',
                }));
              } else {
                setRiggerErrors((e) => ({ ...e, baseRate: '' }));
                updateShift({ base_rate_cents: parsed });
              }
            }}
            maxLength={MAX_LENGTHS.LINE_ITEM_PRICE_INPUT}
            placeholder={
              riggerMeta.shift.rate_mode === 'day' ? '1200.00' : '115.00'
            }
            keyboardType="decimal-pad"
            sensitive
            error={riggerErrors.baseRate || undefined}
            containerStyle={styles.half}
          />
          <FieldTextInput
            label={`Ordinary 1x (${unitWord})`}
            value={ordinaryQtyInput}
            onChangeText={(v) => {
              setOrdinaryQtyInput(v);
              const trimmed = v.trim();
              if (trimmed.length === 0) {
                setRiggerErrors((e) => ({ ...e, ordQty: '' }));
                updateShift({ ordinary_qty: 0 });
                return;
              }
              if (!/^\d{1,4}(?:\.\d{1,4})?$/.test(trimmed)) {
                setRiggerErrors((e) => ({
                  ...e,
                  ordQty: 'Enter a valid number (e.g. 8 or 7.5).',
                }));
              } else {
                setRiggerErrors((e) => ({ ...e, ordQty: '' }));
                updateShift({ ordinary_qty: parseSafeQty(v) });
              }
            }}
            maxLength={10}
            placeholder={riggerMeta.shift.rate_mode === 'day' ? '1' : '8'}
            keyboardType="decimal-pad"
            error={riggerErrors.ordQty || undefined}
            containerStyle={styles.half}
          />
        </View>

        <View style={styles.twoCol}>
          <FieldTextInput
            label={`Overtime 1.5x (${unitWord})`}
            value={ot15QtyInput}
            onChangeText={(v) => {
              setOt15QtyInput(v);
              const trimmed = v.trim();
              if (trimmed.length === 0) {
                setRiggerErrors((e) => ({ ...e, ot15Qty: '' }));
                updateShift({ overtime_1_5x_qty: 0 });
                return;
              }
              if (!/^\d{1,4}(?:\.\d{1,4})?$/.test(trimmed)) {
                setRiggerErrors((e) => ({
                  ...e,
                  ot15Qty: 'Enter a valid number (e.g. 2 or 1.5).',
                }));
              } else {
                setRiggerErrors((e) => ({ ...e, ot15Qty: '' }));
                updateShift({ overtime_1_5x_qty: parseSafeQty(v) });
              }
            }}
            maxLength={10}
            placeholder="2"
            keyboardType="decimal-pad"
            error={riggerErrors.ot15Qty || undefined}
            helperText={`Rate: ${formatCentsToDollars(shiftBreakdown.overtime_1_5x_unit_cents)}`}
            containerStyle={styles.half}
          />
          <FieldTextInput
            label={`Double Time 2x (${unitWord})`}
            value={ot2QtyInput}
            onChangeText={(v) => {
              setOt2QtyInput(v);
              const trimmed = v.trim();
              if (trimmed.length === 0) {
                setRiggerErrors((e) => ({ ...e, ot2Qty: '' }));
                updateShift({ overtime_2x_qty: 0 });
                return;
              }
              if (!/^\d{1,4}(?:\.\d{1,4})?$/.test(trimmed)) {
                setRiggerErrors((e) => ({
                  ...e,
                  ot2Qty: 'Enter a valid number (e.g. 1 or 0.5).',
                }));
              } else {
                setRiggerErrors((e) => ({ ...e, ot2Qty: '' }));
                updateShift({ overtime_2x_qty: parseSafeQty(v) });
              }
            }}
            maxLength={10}
            placeholder="0"
            keyboardType="decimal-pad"
            error={riggerErrors.ot2Qty || undefined}
            helperText={`Rate: ${formatCentsToDollars(shiftBreakdown.overtime_2x_unit_cents)}`}
            containerStyle={styles.half}
          />
        </View>

        <View style={styles.twoCol}>
          <FieldTextInput
            label="Allowances ($)"
            value={allowancesInput}
            onChangeText={(v) => {
              setAllowancesInput(v);
              const trimmed = v.trim();
              if (trimmed.length === 0) {
                setRiggerErrors((e) => ({ ...e, allowances: '' }));
                updateShift({ allowances_cents: 0 });
                return;
              }
              const parsed = parseDollarsToCents(v);
              if (parsed === null) {
                setRiggerErrors((e) => ({
                  ...e,
                  allowances: 'Enter a valid dollar amount (e.g. 65.00).',
                }));
              } else {
                setRiggerErrors((e) => ({ ...e, allowances: '' }));
                updateShift({ allowances_cents: parsed });
              }
            }}
            maxLength={MAX_LENGTHS.LINE_ITEM_PRICE_INPUT}
            placeholder="65.00"
            keyboardType="decimal-pad"
            sensitive
            error={riggerErrors.allowances || undefined}
            containerStyle={styles.half}
          />
          <FieldTextInput
            label="Allowance Label"
            value={riggerMeta.shift.allowance_label}
            onChangeText={(v) => updateShift({ allowance_label: v })}
            maxLength={TRADE_PACK_MAX_LENGTHS.ALLOWANCE_LABEL}
            placeholder="Travel & Crib"
            containerStyle={styles.half}
          />
        </View>

        <View style={styles.shiftPreviewBox}>
          <Text style={styles.shiftPreviewLabel}>CALCULATED SHIFT TOTAL:</Text>
          <Text style={styles.shiftPreviewValue}>
            {formatCentsToDollars(shiftBreakdown.shift_total_cents)}
          </Text>
        </View>

        <FieldButton
          label="+ ADD SHIFT & ALLOWANCES TO BILLABLE ITEMS"
          variant="primary"
          loading={busyRiggerApply}
          disabled={hasRiggerInputError || shiftBreakdown.shift_total_cents <= 0}
          onPress={handleApplyShiftToBillable}
        />
      </View>

      <View style={styles.subSection}>
        <Text style={styles.subHeading}>
          PAGE 2 SUPERVISOR-SIGNED TIMESHEET
        </Text>

        <FieldToggleRow
          label="Attach Page 2 Timesheet to PDF"
          description="Appends a dedicated Supervisor-Signed Timesheet page on PDF export"
          value={riggerMeta.include_timesheet_page}
          onValueChange={(val) => updateRigger({ include_timesheet_page: val })}
          yesLabel="ATTACH"
          noLabel="OFF"
        />

        {riggerMeta.include_timesheet_page ? (
          <View>
            <FieldTextInput
              label="Plant / Rigging Crew Unit"
              value={riggerMeta.equipment_unit}
              onChangeText={(v) => updateRigger({ equipment_unit: v })}
              maxLength={TRADE_PACK_MAX_LENGTHS.EQUIPMENT_UNIT}
              placeholder="e.g. 25T Franna + Advanced Rigger"
            />
            <View style={styles.twoCol}>
              <FieldTextInput
                label="Shift Start"
                value={riggerMeta.shift_start}
                onChangeText={(v) => updateRigger({ shift_start: v })}
                maxLength={TRADE_PACK_MAX_LENGTHS.SHIFT_TIME}
                placeholder="06:30"
                containerStyle={styles.half}
              />
              <FieldTextInput
                label="Shift Finish"
                value={riggerMeta.shift_finish}
                onChangeText={(v) => updateRigger({ shift_finish: v })}
                maxLength={TRADE_PACK_MAX_LENGTHS.SHIFT_TIME}
                placeholder="16:30"
                containerStyle={styles.half}
              />
            </View>
            <View style={styles.twoCol}>
              <FieldTextInput
                label="Site Supervisor Name"
                value={riggerMeta.supervisor_name}
                onChangeText={(v) => updateRigger({ supervisor_name: v })}
                maxLength={TRADE_PACK_MAX_LENGTHS.SUPERVISOR_NAME}
                placeholder="Mick Taylor"
                autoCapitalize="words"
                sensitive
                containerStyle={styles.half}
              />
              <FieldTextInput
                label="Supervisor Role"
                value={riggerMeta.supervisor_role}
                onChangeText={(v) => updateRigger({ supervisor_role: v })}
                maxLength={TRADE_PACK_MAX_LENGTHS.SUPERVISOR_ROLE}
                placeholder="Crane / Site Sup"
                containerStyle={styles.half}
              />
            </View>

            {riggerMeta.supervisor_signature_path ? (
              <View style={styles.sigRecordedBadge}>
                <Text style={styles.sigRecordedText}>
                  ✓ Supervisor signature saved ({riggerMeta.supervisor_signed_at?.replace('T', ' ').slice(0, 16) ?? 'Signed'})
                </Text>
              </View>
            ) : null}

            <FieldButton
              label="✍️ SIGN SUPERVISOR TIMESHEET (KIOSK)"
              variant="outline"
              onPress={onRequestSupervisorSignatureKiosk}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    padding: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  flex: {
    flex: 1,
  },
  sectionTitle: {
    color: FIELD_COLORS.amber,
    fontSize: 15,
    fontWeight: '900',
    letterSpacing: 0.6,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  subSection: {
    marginTop: 8,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
  },
  subHeading: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.5,
    marginBottom: 10,
  },
  twoCol: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_SM,
  },
  half: {
    flex: 1,
  },
  pillPrompt: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '800',
    marginBottom: 6,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  pill: {
    minHeight: 42,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    backgroundColor: FIELD_COLORS.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modePill: {
    flex: 1,
    minHeight: 48,
    borderRadius: 8,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    backgroundColor: FIELD_COLORS.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillSelected: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  pillText: {
    color: FIELD_COLORS.text,
    fontSize: 12,
    fontWeight: '900',
  },
  pillTextSelected: {
    color: FIELD_COLORS.blackText,
  },
  logRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: 8,
    padding: 10,
    marginBottom: 8,
    gap: 10,
  },
  logTitle: {
    color: FIELD_COLORS.text,
    fontSize: 15,
    fontWeight: '800',
  },
  logMeta: {
    color: FIELD_COLORS.amber,
    fontSize: 12.5,
    fontWeight: '700',
    marginTop: 2,
  },
  smallDelBtn: {
    minWidth: 70,
    minHeight: 44,
    paddingHorizontal: 10,
  },
  shiftPreviewBox: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.amber,
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
  },
  shiftPreviewLabel: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '800',
  },
  shiftPreviewValue: {
    color: FIELD_COLORS.amber,
    fontSize: 20,
    fontWeight: '900',
  },
  sigRecordedBadge: {
    backgroundColor: '#052E16',
    borderWidth: 1,
    borderColor: FIELD_COLORS.successGreen,
    borderRadius: 8,
    padding: 10,
    marginBottom: 10,
  },
  sigRecordedText: {
    color: FIELD_COLORS.successGreen,
    fontSize: 13,
    fontWeight: '800',
  },
});
