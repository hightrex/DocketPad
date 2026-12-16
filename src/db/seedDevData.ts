import { calculateDocumentTotals } from '../domain/tax';
import { createRepositories, type DocketPadRepositories } from './repositories';
import type {
  BusinessProfile,
  Client,
  DatabaseExecutor,
  DocumentRecord,
  Job,
  LineItem,
  QuickKit,
} from './types';

function computeSnapshotTotals(
  items: readonly LineItem[],
  gstRegistered: boolean,
  docType: DocumentRecord['doc_type'],
  amountPaidCents: number
) {
  return calculateDocumentTotals({
    lines: items.map((item) => ({
      qty: item.qty,
      unit_price_cents: item.unit_price_cents,
      is_tax_inclusive: item.is_tax_inclusive,
      gst_applicable: item.gst_applicable,
    })),
    gst_registered: gstRegistered,
    doc_type: docType,
    amount_paid_cents: amountPaidCents,
  });
}

/**
 * Seeds realistic Australian trade clients, jobs, line items, documents, and quick kits
 * when the encrypted database is completely empty (no business profile and no clients).
 * Idempotent: returns `false` without modifying anything if data already exists.
 */
export async function seedDevDataIfEmpty(
  executor: DatabaseExecutor,
  repos: DocketPadRepositories,
  nowMs: number = Date.now()
): Promise<boolean> {
  const [existingProfile, existingClients] = await Promise.all([
    repos.businessProfile.get(),
    repos.clients.listAll(),
  ]);

  if (existingProfile !== null || existingClients.length > 0) {
    return false;
  }

  const hoursAgo = (hours: number): string =>
    new Date(nowMs - hours * 3_600_000).toISOString();
  const daysAgo = (days: number): string =>
    new Date(nowMs - days * 86_400_000).toISOString();

  const profile: BusinessProfile = {
    name: 'Southern Cross Electrical & Solar',
    abn: '51824753556',
    gst_registered: true,
    trade_pack: 'sparky',
    licence_no: 'EC-084921',
    payid: 'accounts@southerncross.com.au',
    bsb: '062-000',
    acc: '10489231',
    logo_path: null,
    next_invoice_num: 1004,
    default_markup_pct: 20,
    biometric_lock_enabled: false,
  };

  const clients: readonly Client[] = [
    {
      id: 'client-seed-1',
      name: "Liam O'Connor",
      phone: '0412 348 910',
      email: 'liam.oconnor@example.com.au',
      abn: null,
      address: '42 Illawarra Rd, Marrickville NSW 2204',
    },
    {
      id: 'client-seed-2',
      name: 'Bayside Strata Management Pty Ltd',
      phone: '0428 771 204',
      email: 'maintenance@baysidestrata.example.com.au',
      abn: '53004085616',
      address: '118 The Grand Parade, Brighton-Le-Sands NSW 2216',
    },
    {
      id: 'client-seed-3',
      name: 'Sarah & Tom Henderson',
      phone: '0409 615 832',
      email: 'sarah.henderson@example.com.au',
      abn: null,
      address: '17 Darling St, Balmain NSW 2041',
    },
    {
      id: 'client-seed-4',
      name: 'Harbourview Cafe & Roastery',
      phone: '0431 904 512',
      email: 'accounts@harbourviewcafe.example.com.au',
      abn: '33007457141',
      address: '84 Harris St, Pyrmont NSW 2009',
    },
    {
      id: 'client-seed-5',
      name: 'Marcus Chen',
      phone: '0419 227 408',
      email: 'marcus.chen@example.com.au',
      abn: null,
      address: '205 Victoria Ave, Chatswood NSW 2067',
    },
  ];

  const jobs: readonly Job[] = [
    {
      id: 'job-seed-1',
      client_id: 'client-seed-1',
      status: 'active',
      trade_meta_json: null,
      notes: 'Main switchboard upgrade to 6x RCBOs + surge diverter. Meter box lock code 4412.',
      created_at: daysAgo(1),
      updated_at: hoursAgo(2),
    },
    {
      id: 'job-seed-2',
      client_id: 'client-seed-3',
      status: 'active',
      trade_meta_json: null,
      notes: 'Hang 3x kitchen island pendants and swap lounge switch to trailing-edge LED dimmer.',
      created_at: daysAgo(2),
      updated_at: daysAgo(1),
    },
    {
      id: 'job-seed-3',
      client_id: 'client-seed-4',
      status: 'quoted',
      trade_meta_json: null,
      notes: 'Dedicated 3-phase 20A circuit for La Marzocco espresso machine + 4x double GPOs behind counter.',
      created_at: daysAgo(4),
      updated_at: daysAgo(3),
    },
    {
      id: 'job-seed-4',
      client_id: 'client-seed-2',
      status: 'invoiced',
      trade_meta_json: JSON.stringify({
        sparky: {
          switchboard_circuit_id: 'MSB-Basement / C2 Carpark Lighting',
          insulation_resistance_mohm: '>200',
          earth_continuity_ohm: '0.26',
          rcd_trip_time_ms: '18',
          include_on_pdf: true,
          compliance_log: [],
        },
      }),
      notes: 'Basement carpark LED batten replacements (12 units) & 6-month emergency exit light compliance test.',
      created_at: daysAgo(12),
      updated_at: daysAgo(10),
    },
    {
      id: 'job-seed-5',
      client_id: 'client-seed-5',
      status: 'invoiced',
      trade_meta_json: null,
      notes: '7kW single-phase EV wallbox installation in garage with CT clamp load management.',
      created_at: daysAgo(6),
      updated_at: daysAgo(4),
    },
  ];

  const lineItemsByJob: Record<string, readonly LineItem[]> = {
    'job-seed-1': [
      {
        id: 'li-seed-1',
        job_id: 'job-seed-1',
        type: 'callout',
        description: 'Callout & switchboard isolation inspection',
        qty: 1,
        unit_price_cents: 12_000,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: null,
      },
      {
        id: 'li-seed-2',
        job_id: 'job-seed-1',
        type: 'part',
        description: 'Hager 18-pole enclosure + 6x 20A RCBOs + surge arrestor',
        qty: 1,
        unit_price_cents: 48_500,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: 41_800,
      },
      {
        id: 'li-seed-3',
        job_id: 'job-seed-1',
        type: 'labour',
        description: 'Switchboard rewiring, earth stake test & CCEW cert',
        qty: 3.5,
        unit_price_cents: 13_500,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: null,
      },
    ],
    'job-seed-2': [
      {
        id: 'li-seed-4',
        job_id: 'job-seed-2',
        type: 'labour',
        description: 'Pendant installation & dimmer fit-off (2 hrs)',
        qty: 2,
        unit_price_cents: 13_500,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: null,
      },
      {
        id: 'li-seed-5',
        job_id: 'job-seed-2',
        type: 'part',
        description: 'Clipsal Iconic 300W LED rotary dimmer mechanism',
        qty: 1,
        unit_price_cents: 7_800,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: 6_490,
      },
    ],
    'job-seed-3': [
      {
        id: 'li-seed-6',
        job_id: 'job-seed-3',
        type: 'part',
        description: '20A 3-phase 5-pin outlet, RCBO & 4mm2 Orange Circular cable (25m)',
        qty: 1,
        unit_price_cents: 64_000,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: 56_100,
      },
      {
        id: 'li-seed-7',
        job_id: 'job-seed-3',
        type: 'part',
        description: 'Clipsal 2000 double GPOs & stainless steel splashback plates',
        qty: 4,
        unit_price_cents: 4_500,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: 14_080,
      },
      {
        id: 'li-seed-8',
        job_id: 'job-seed-3',
        type: 'labour',
        description: 'After-hours commercial rough-in, termination & testing',
        qty: 5,
        unit_price_cents: 15_000,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: null,
      },
    ],
    'job-seed-4': [
      {
        id: 'li-seed-9',
        job_id: 'job-seed-4',
        type: 'part',
        description: 'Pierlite 1200mm IP65 weatherproof LED battens',
        qty: 12,
        unit_price_cents: 9_500,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: 95_040,
      },
      {
        id: 'li-seed-10',
        job_id: 'job-seed-4',
        type: 'labour',
        description: 'Carpark batten swap & 90-min emergency discharge log',
        qty: 4,
        unit_price_cents: 14_000,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: null,
      },
    ],
    'job-seed-5': [
      {
        id: 'li-seed-11',
        job_id: 'job-seed-5',
        type: 'part',
        description: 'Type-A 40A RCBO, 6mm2 twin & earth (18m) + CT clamp',
        qty: 1,
        unit_price_cents: 39_000,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: 33_550,
      },
      {
        id: 'li-seed-12',
        job_id: 'job-seed-5',
        type: 'labour',
        description: 'EV wallbox mounting, conduit run & commissioning',
        qty: 4,
        unit_price_cents: 13_500,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: null,
      },
    ],
  };

  const quoteItems = lineItemsByJob['job-seed-3'] ?? [];
  const quoteTotals = computeSnapshotTotals(quoteItems, true, 'quote', 0);

  const inv4Items = lineItemsByJob['job-seed-4'] ?? [];
  const inv4Totals = computeSnapshotTotals(inv4Items, true, 'invoice', 0);

  const inv5Items = lineItemsByJob['job-seed-5'] ?? [];
  const inv5Totals = computeSnapshotTotals(inv5Items, true, 'invoice', 50_000);

  const documents: readonly DocumentRecord[] = [
    {
      id: 'doc-seed-1',
      job_id: 'job-seed-3',
      doc_type: 'quote',
      doc_number: 'Q-1001',
      status: 'sent',
      subtotal_cents: quoteTotals.subtotal_cents,
      gst_cents: quoteTotals.gst_cents,
      total_cents: quoteTotals.total_cents,
      amount_paid_cents: 0,
      signature_path: null,
      issued_at: daysAgo(3),
      paid_at: null,
      related_document_id: null,
      lines_snapshot_json: JSON.stringify(quoteItems),
      void_reason: null,
      voided_at: null,
      gst_registered: true,
    },
    {
      id: 'doc-seed-2',
      job_id: 'job-seed-4',
      doc_type: 'invoice',
      doc_number: 'INV-1002',
      status: 'sent',
      subtotal_cents: inv4Totals.subtotal_cents,
      gst_cents: inv4Totals.gst_cents,
      total_cents: inv4Totals.total_cents,
      amount_paid_cents: 0,
      signature_path: null,
      issued_at: daysAgo(10),
      paid_at: null,
      related_document_id: null,
      lines_snapshot_json: JSON.stringify(inv4Items),
      void_reason: null,
      voided_at: null,
      gst_registered: true,
    },
    {
      id: 'doc-seed-3',
      job_id: 'job-seed-5',
      doc_type: 'invoice',
      doc_number: 'INV-1003',
      status: 'partial',
      subtotal_cents: inv5Totals.subtotal_cents,
      gst_cents: inv5Totals.gst_cents,
      total_cents: inv5Totals.total_cents,
      amount_paid_cents: 50_000,
      signature_path: null,
      issued_at: daysAgo(4),
      paid_at: null,
      related_document_id: null,
      lines_snapshot_json: JSON.stringify(inv5Items),
      void_reason: null,
      voided_at: null,
      gst_registered: true,
    },
  ];

  const quickKits: readonly QuickKit[] = [
    {
      id: 'kit-seed-1',
      name: 'Standard Callout + 1hr Labour',
      items_json: JSON.stringify([
        {
          type: 'callout',
          description: 'Service callout & fault diagnostics',
          qty: 1,
          unit_price_cents: 12_000,
          is_tax_inclusive: false,
          gst_applicable: true,
        },
        {
          type: 'labour',
          description: 'Licensed electrician labour (1 hr)',
          qty: 1,
          unit_price_cents: 13_500,
          is_tax_inclusive: false,
          gst_applicable: true,
        },
      ]),
    },
    {
      id: 'kit-seed-2',
      name: 'RCBO Safety Switch Supply & Fit',
      items_json: JSON.stringify([
        {
          type: 'part',
          description: '20A Type-A RCBO safety switch',
          qty: 1,
          unit_price_cents: 8_500,
          is_tax_inclusive: false,
          gst_applicable: true,
        },
        {
          type: 'labour',
          description: 'Install, trip-time test & compliance label',
          qty: 1,
          unit_price_cents: 13_500,
          is_tax_inclusive: false,
          gst_applicable: true,
        },
      ]),
    },
  ];

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    await txRepos.businessProfile.upsert(profile);
    for (const client of clients) {
      await txRepos.clients.create(client);
    }
    for (const job of jobs) {
      await txRepos.jobs.create(job);
      const items = lineItemsByJob[job.id] ?? [];
      for (const item of items) {
        await txRepos.lineItems.create(item);
      }
    }
    for (const doc of documents) {
      await txRepos.documents.create(doc);
    }
    for (const kit of quickKits) {
      await txRepos.quickKits.create(kit);
    }
  });

  return true;
}
