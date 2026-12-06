import {
  addGstToExclusiveCents,
  applyMarkupCents,
  ATO_BUYER_IDENTITY_THRESHOLD_CENTS,
  calculateDocumentTotals,
  calculateLineItem,
  calculatePaymentSummary,
  extractGstFromInclusiveCents,
  resolveDocumentTitle,
} from '../tax';

describe('ATO Tax & Integer-Cents Pricing Engine', () => {
  describe('Strict Integer-Cents Validation (No Floating-Point Dollars)', () => {
    it('rejects floating-point unit prices and non-integer cent amounts', () => {
      expect(() => addGstToExclusiveCents(19.99)).toThrow(TypeError);
      expect(() => extractGstFromInclusiveCents(110.5)).toThrow(TypeError);
      expect(() =>
        calculateLineItem(
          {
            qty: 1,
            unit_price_cents: 99.95,
            is_tax_inclusive: false,
            gst_applicable: true,
          },
          true
        )
      ).toThrow(TypeError);
      expect(() => calculatePaymentSummary(10000, 50.25)).toThrow(TypeError);
    });

    it('rejects negative prices, negative quantities, and negative payments', () => {
      expect(() => addGstToExclusiveCents(-1)).toThrow(RangeError);
      expect(() => extractGstFromInclusiveCents(-100)).toThrow(RangeError);
      expect(() =>
        calculateLineItem(
          {
            qty: -2,
            unit_price_cents: 5000,
            is_tax_inclusive: false,
            gst_applicable: true,
          },
          true
        )
      ).toThrow(RangeError);
      expect(() => calculatePaymentSummary(10000, -500)).toThrow(RangeError);
    });
  });

  describe('GST Rounding Edge Cases (Commercial Half-Up)', () => {
    it('rounds Ex-GST (+10%) half-cent boundaries accurately', () => {
      // 104c * 10% = 10.4c -> rounds down to 10c
      expect(addGstToExclusiveCents(104)).toEqual({
        subtotal_cents: 104,
        gst_cents: 10,
        total_cents: 114,
      });

      // 105c * 10% = 10.5c -> half-up rounds to 11c
      expect(addGstToExclusiveCents(105)).toEqual({
        subtotal_cents: 105,
        gst_cents: 11,
        total_cents: 116,
      });

      // 999c ($9.99) * 10% = 99.9c -> 100c
      expect(addGstToExclusiveCents(999)).toEqual({
        subtotal_cents: 999,
        gst_cents: 100,
        total_cents: 1099,
      });

      expect(addGstToExclusiveCents(0)).toEqual({
        subtotal_cents: 0,
        gst_cents: 0,
        total_cents: 0,
      });
    });

    it('extracts 1/11th GST from Inc-GST amounts without 1-cent drift', () => {
      // $110.00 inc GST -> $100.00 subtotal + $10.00 GST
      expect(extractGstFromInclusiveCents(11000)).toEqual({
        subtotal_cents: 10000,
        gst_cents: 1000,
        total_cents: 11000,
      });

      // $100.00 inc GST -> 10000 / 11 = 909.09... -> 909c GST + 9091c subtotal = 10000c
      expect(extractGstFromInclusiveCents(10000)).toEqual({
        subtotal_cents: 9091,
        gst_cents: 909,
        total_cents: 10000,
      });

      // 5c / 11 = 0.4545c -> 0c GST; 6c / 11 = 0.5454c -> 1c GST
      expect(extractGstFromInclusiveCents(5)).toEqual({
        subtotal_cents: 5,
        gst_cents: 0,
        total_cents: 5,
      });
      expect(extractGstFromInclusiveCents(6)).toEqual({
        subtotal_cents: 5,
        gst_cents: 1,
        total_cents: 6,
      });
    });

    it('preserves subtotal_cents + gst_cents === total_cents across 0..2500 cents for both modes', () => {
      for (let cents = 0; cents <= 2500; cents += 1) {
        const inc = extractGstFromInclusiveCents(cents);
        expect(inc.subtotal_cents + inc.gst_cents).toBe(inc.total_cents);
        expect(Number.isSafeInteger(inc.subtotal_cents)).toBe(true);
        expect(Number.isSafeInteger(inc.gst_cents)).toBe(true);

        const ex = addGstToExclusiveCents(cents);
        expect(ex.subtotal_cents + ex.gst_cents).toBe(ex.total_cents);
      }
    });

    it('handles fractional labour quantities without IEEE-754 float drift', () => {
      // Classic IEEE-754 trap: 1.15 * 100 === 114.99999999999999 in JS float!
      // Exact rational math must yield 115 cents before GST.
      const line = calculateLineItem(
        {
          qty: 1.15,
          unit_price_cents: 100,
          is_tax_inclusive: false,
          gst_applicable: true,
        },
        true
      );
      expect(line.subtotal_cents).toBe(115);
      expect(line.gst_cents).toBe(12); // 11.5 -> 12 half-up
      expect(line.total_cents).toBe(127);
    });

    it('applies percentage markups accurately in integer cents', () => {
      expect(applyMarkupCents(10000, 25)).toBe(12500);
      expect(applyMarkupCents(333, 15)).toBe(383); // 333 + 49.95 (50) = 383
    });
  });

  describe('Non-GST-Registered Business Rules & Mixed GST / GST-Free Lines', () => {
    it('forces INVOICE title (never TAX INVOICE) and 0 GST when gst_registered is false', () => {
      expect(resolveDocumentTitle(false, 'invoice')).toBe('INVOICE');
      expect(resolveDocumentTitle(true, 'invoice')).toBe('TAX INVOICE');
      expect(resolveDocumentTitle(false, 'quote')).toBe('QUOTE');
      expect(resolveDocumentTitle(false, 'credit_note')).toBe('CREDIT NOTE');

      const summary = calculateDocumentTotals({
        gst_registered: false,
        doc_type: 'invoice',
        lines: [
          {
            qty: 2,
            unit_price_cents: 12000,
            is_tax_inclusive: false,
            gst_applicable: true,
          },
          {
            qty: 1,
            unit_price_cents: 5500,
            is_tax_inclusive: true,
            gst_applicable: true,
          },
        ],
      });

      expect(summary.documentTitle).toBe('INVOICE');
      expect(summary.gst_cents).toBe(0);
      expect(summary.subtotal_cents).toBe(29500);
      expect(summary.total_cents).toBe(29500);
      expect(summary.requiresBuyerIdentity).toBe(false);
    });

    it('calculates mixed Ex-GST taxable, Inc-GST taxable, and GST-free lines accurately', () => {
      const summary = calculateDocumentTotals({
        gst_registered: true,
        doc_type: 'invoice',
        lines: [
          // 1.5 hrs labour @ $120.00/hr Ex-GST -> subtotal $180.00 (18000c), GST $18.00 (1800c), total $198.00 (19800c)
          {
            qty: 1.5,
            unit_price_cents: 12000,
            is_tax_inclusive: false,
            gst_applicable: true,
          },
          // 2 parts @ $55.00 Inc-GST -> total $110.00 (11000c), GST $10.00 (1000c), subtotal $100.00 (10000c)
          {
            qty: 2,
            unit_price_cents: 5500,
            is_tax_inclusive: true,
            gst_applicable: true,
          },
          // 1 statutory inspection fee @ $45.00 GST-free -> subtotal $45.00 (4500c), GST 0c, total $45.00 (4500c)
          {
            qty: 1,
            unit_price_cents: 4500,
            is_tax_inclusive: false,
            gst_applicable: false,
          },
        ],
      });

      expect(summary.documentTitle).toBe('TAX INVOICE');
      expect(summary.subtotal_cents).toBe(18000 + 10000 + 4500); // 32500c
      expect(summary.gst_cents).toBe(1800 + 1000 + 0); // 2800c
      expect(summary.total_cents).toBe(19800 + 11000 + 4500); // 35300c
      expect(summary.subtotal_cents + summary.gst_cents).toBe(summary.total_cents);
    });
  });

  describe('ATO $1,000 Buyer Identity Guardrail', () => {
    it('sets requiresBuyerIdentity = false at $999.99 (99999 cents) inc. GST', () => {
      const summary = calculateDocumentTotals({
        gst_registered: true,
        lines: [
          {
            qty: 1,
            unit_price_cents: ATO_BUYER_IDENTITY_THRESHOLD_CENTS - 1, // 99,999c
            is_tax_inclusive: true,
            gst_applicable: true,
          },
        ],
      });

      expect(summary.total_cents).toBe(99999);
      expect(summary.requiresBuyerIdentity).toBe(false);
    });

    it('sets requiresBuyerIdentity = true at exactly $1,000.00 (100000 cents) and above when GST-registered', () => {
      const exactThousand = calculateDocumentTotals({
        gst_registered: true,
        lines: [
          {
            qty: 1,
            unit_price_cents: ATO_BUYER_IDENTITY_THRESHOLD_CENTS, // 100,000c
            is_tax_inclusive: true,
            gst_applicable: true,
          },
        ],
      });

      expect(exactThousand.total_cents).toBe(100000);
      expect(exactThousand.requiresBuyerIdentity).toBe(true);

      // Crossed $1,000 threshold via Ex-GST + 10% addition ($910.00 ex-GST -> $1,001.00 inc-GST)
      const crossedViaGst = calculateDocumentTotals({
        gst_registered: true,
        lines: [
          {
            qty: 1,
            unit_price_cents: 91000,
            is_tax_inclusive: false,
            gst_applicable: true,
          },
        ],
      });

      expect(crossedViaGst.total_cents).toBe(100100);
      expect(crossedViaGst.requiresBuyerIdentity).toBe(true);
    });

    it('keeps requiresBuyerIdentity = false at >= $1,000 when NOT GST-registered', () => {
      const nonGstLargeInvoice = calculateDocumentTotals({
        gst_registered: false,
        lines: [
          {
            qty: 1,
            unit_price_cents: 150000,
            is_tax_inclusive: false,
            gst_applicable: false,
          },
        ],
      });

      expect(nonGstLargeInvoice.total_cents).toBe(150000);
      expect(nonGstLargeInvoice.documentTitle).toBe('INVOICE');
      expect(nonGstLargeInvoice.requiresBuyerIdentity).toBe(false);
    });
  });

  describe('Partial Payments & Balance Tracking', () => {
    it('tracks draft/sent unpaid, partial deposits, full settlement, overpayment, and void status', () => {
      // Unpaid sent invoice
      const unpaid = calculateDocumentTotals({
        gst_registered: true,
        current_status: 'sent',
        amount_paid_cents: 0,
        lines: [
          {
            qty: 1,
            unit_price_cents: 55000,
            is_tax_inclusive: true,
            gst_applicable: true,
          },
        ],
      });
      expect(unpaid.derived_status).toBe('sent');
      expect(unpaid.balance_due_cents).toBe(55000);
      expect(unpaid.overpaid_cents).toBe(0);

      // Partial deposit ($200.00 paid on $550.00 total)
      const partial = calculateDocumentTotals({
        gst_registered: true,
        current_status: 'sent',
        amount_paid_cents: 20000,
        lines: [
          {
            qty: 1,
            unit_price_cents: 55000,
            is_tax_inclusive: true,
            gst_applicable: true,
          },
        ],
      });
      expect(partial.derived_status).toBe('partial');
      expect(partial.balance_due_cents).toBe(35000);
      expect(partial.overpaid_cents).toBe(0);

      // Full payment ($550.00 paid)
      const paid = calculatePaymentSummary(55000, 55000, 'partial');
      expect(paid.derived_status).toBe('paid');
      expect(paid.balance_due_cents).toBe(0);
      expect(paid.overpaid_cents).toBe(0);

      // Overpayment ($560.00 paid on $550.00 total)
      const overpaid = calculatePaymentSummary(55000, 56000, 'sent');
      expect(overpaid.derived_status).toBe('paid');
      expect(overpaid.balance_due_cents).toBe(0);
      expect(overpaid.overpaid_cents).toBe(1000);

      // Void document remains void
      const voidDoc = calculatePaymentSummary(55000, 20000, 'void');
      expect(voidDoc.derived_status).toBe('void');
    });
  });
});
