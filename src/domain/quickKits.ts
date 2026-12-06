/**
 * Quick Kit templates & JSON codec for 1-tap line-item bundles.
 * Pure TypeScript (zero Expo/RN imports).
 */

import type { LineItemType, QuickKit, TradePack } from '../db/types';

export interface QuickKitLineTemplate {
  readonly type: LineItemType;
  readonly description: string;
  readonly qty: number;
  readonly unit_price_cents: number;
  readonly gst_applicable: boolean;
}

const VALID_ITEM_TYPES: readonly LineItemType[] = [
  'labour',
  'part',
  'callout',
  'allowance',
];

function isValidKitItem(candidate: unknown): candidate is QuickKitLineTemplate {
  if (typeof candidate !== 'object' || candidate === null) {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  if (
    typeof obj.type !== 'string' ||
    !VALID_ITEM_TYPES.includes(obj.type as LineItemType)
  ) {
    return false;
  }
  if (typeof obj.description !== 'string' || obj.description.trim().length === 0) {
    return false;
  }
  if (typeof obj.qty !== 'number' || !Number.isFinite(obj.qty) || obj.qty <= 0) {
    return false;
  }
  if (
    typeof obj.unit_price_cents !== 'number' ||
    !Number.isSafeInteger(obj.unit_price_cents) ||
    obj.unit_price_cents < 0
  ) {
    return false;
  }
  if (typeof obj.gst_applicable !== 'boolean') {
    return false;
  }
  return true;
}

/**
 * Parses and strictly validates a QuickKit's `items_json` string.
 */
export function parseQuickKitItems(itemsJson: string): QuickKitLineTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(itemsJson);
  } catch {
    throw new Error('Quick Kit contains invalid JSON.');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Quick Kit items_json must be an array.');
  }

  const result: QuickKitLineTemplate[] = [];
  for (const entry of parsed) {
    if (!isValidKitItem(entry)) {
      throw new Error('Quick Kit contains an invalid line item template.');
    }
    result.push({
      type: entry.type,
      description: entry.description.trim(),
      qty: entry.qty,
      unit_price_cents: entry.unit_price_cents,
      gst_applicable: entry.gst_applicable,
    });
  }
  return result;
}

/**
 * Serializes validated QuickKit templates into canonical JSON.
 */
export function serializeQuickKitItems(
  items: readonly QuickKitLineTemplate[]
): string {
  return JSON.stringify(
    items.map((item) => ({
      type: item.type,
      description: item.description.trim(),
      qty: item.qty,
      unit_price_cents: item.unit_price_cents,
      gst_applicable: item.gst_applicable,
    }))
  );
}

const GENERAL_DEFAULT_KITS: readonly QuickKit[] = [
  {
    id: 'builtin-general-callout',
    name: 'Standard Callout + 1hr Labour',
    items_json: serializeQuickKitItems([
      {
        type: 'callout',
        description: 'Site Callout & Travel Fee',
        qty: 1,
        unit_price_cents: 9500,
        gst_applicable: true,
      },
      {
        type: 'labour',
        description: 'Standard Trade Labour (1 hr)',
        qty: 1,
        unit_price_cents: 12000,
        gst_applicable: true,
      },
    ]),
  },
  {
    id: 'builtin-general-consumables',
    name: 'Consumables & Hardware Allowance',
    items_json: serializeQuickKitItems([
      {
        type: 'allowance',
        description: 'Fasteners, Sealants & Workshop Consumables',
        qty: 1,
        unit_price_cents: 4500,
        gst_applicable: true,
      },
    ]),
  },
];

const SPARKY_DEFAULT_KITS: readonly QuickKit[] = [
  {
    id: 'builtin-sparky-rcd',
    name: 'Safety Switch / RCD Replacement Kit',
    items_json: serializeQuickKitItems([
      {
        type: 'callout',
        description: 'Electrical Callout & Testing',
        qty: 1,
        unit_price_cents: 9900,
        gst_applicable: true,
      },
      {
        type: 'part',
        description: 'RCBO Safety Switch 20A',
        qty: 1,
        unit_price_cents: 6500,
        gst_applicable: true,
      },
      {
        type: 'labour',
        description: 'Licensed Sparky Installation & Compliance Test (1 hr)',
        qty: 1,
        unit_price_cents: 13500,
        gst_applicable: true,
      },
    ]),
  },
  {
    id: 'builtin-sparky-gpo',
    name: 'Double GPO Powerpoint Install',
    items_json: serializeQuickKitItems([
      {
        type: 'part',
        description: 'Double GPO Outlet & Mounting Block',
        qty: 1,
        unit_price_cents: 3200,
        gst_applicable: true,
      },
      {
        type: 'labour',
        description: 'Cable Run & GPO Fit-Off',
        qty: 1,
        unit_price_cents: 12000,
        gst_applicable: true,
      },
    ]),
  },
];

const MECHANIC_DEFAULT_KITS: readonly QuickKit[] = [
  {
    id: 'builtin-mechanic-service',
    name: 'Minor Logbook Service Kit',
    items_json: serializeQuickKitItems([
      {
        type: 'callout',
        description: 'Mobile Mechanic Callout & Scan',
        qty: 1,
        unit_price_cents: 8500,
        gst_applicable: true,
      },
      {
        type: 'part',
        description: 'Full Synthetic Oil + Filter Kit',
        qty: 1,
        unit_price_cents: 11500,
        gst_applicable: true,
      },
      {
        type: 'labour',
        description: 'Service & Safety Inspection Labour (1.5 hrs)',
        qty: 1.5,
        unit_price_cents: 13000,
        gst_applicable: true,
      },
    ]),
  },
  {
    id: 'builtin-mechanic-diag',
    name: 'ECU Diagnostic & Fault Scan',
    items_json: serializeQuickKitItems([
      {
        type: 'labour',
        description: 'OBD-II / Diagnostic Fault Trace (1 hr)',
        qty: 1,
        unit_price_cents: 14500,
        gst_applicable: true,
      },
    ]),
  },
];

const RIGGER_DEFAULT_KITS: readonly QuickKit[] = [
  {
    id: 'builtin-rigger-inspect',
    name: 'Rigging Setup & Gear Inspection Kit',
    items_json: serializeQuickKitItems([
      {
        type: 'callout',
        description: 'Site Mobilisation & Crane/Lift Prep',
        qty: 1,
        unit_price_cents: 16500,
        gst_applicable: true,
      },
      {
        type: 'labour',
        description: 'Licensed Rigger / Dogman Shift (4 hrs)',
        qty: 4,
        unit_price_cents: 11000,
        gst_applicable: true,
      },
      {
        type: 'allowance',
        description: 'Shackles, Slings & Tagging Allowance',
        qty: 1,
        unit_price_cents: 6500,
        gst_applicable: true,
      },
    ]),
  },
];

/**
 * Returns built-in Australian trade-pack Quick Kits tailored to the tradie's trade pack.
 */
export function getDefaultQuickKitsForTradePack(
  tradePack: TradePack
): readonly QuickKit[] {
  switch (tradePack) {
    case 'sparky':
      return [...SPARKY_DEFAULT_KITS, ...GENERAL_DEFAULT_KITS];
    case 'mechanic':
      return [...MECHANIC_DEFAULT_KITS, ...GENERAL_DEFAULT_KITS];
    case 'rigger':
      return [...RIGGER_DEFAULT_KITS, ...GENERAL_DEFAULT_KITS];
    case 'general':
    default:
      return GENERAL_DEFAULT_KITS;
  }
}
