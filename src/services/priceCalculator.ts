import { PRICING_CONFIG } from '../config/pricing.ts';

export type PrintMode = 'single_side' | 'double_side' | 'custom_pages' | 'micro_print';

export interface PriceCalculationInput {
  mode: PrintMode;
  totalSourcePages: number;
  customPagesCount?: number;
  customDuplex?: boolean;
  copies: number;
}

export interface PriceBreakdownLine {
  label: string;
  detail: string;
  amount: number;
}

export interface PriceCalculationResult {
  mode: PrintMode;
  currencySymbol: string;
  pagesToPrint: number;
  physicalSheetsPerCopy: number;
  totalPhysicalSheets: number;
  copies: number;
  subtotalPerCopy: number;
  totalPrice: number;
  breakdown: PriceBreakdownLine[];
}

export interface ParsedPageRangeResult {
  pages: number[];
  error: string | null;
}

export function parsePageRanges(input: string, maxPages: number): ParsedPageRangeResult {
  const trimmed = input.trim();
  if (!trimmed) {
    return {
      pages: [],
      error: 'Enter page numbers or ranges (for example: 1, 3, 5-8).',
    };
  }

  if (maxPages < 1) {
    return {
      pages: [],
      error: 'Upload at least one page before selecting custom pages.',
    };
  }

  const tokens = trimmed.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) {
    return {
      pages: [],
      error: 'Enter valid page numbers separated by commas.',
    };
  }

  const pageSet = new Set<number>();

  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const page = Number(token);
      if (page < 1 || page > maxPages) {
        return {
          pages: [],
          error: `Page ${page} is out of range (uploaded total: ${maxPages} ${maxPages === 1 ? 'page' : 'pages'}).`,
        };
      }
      pageSet.add(page);
    } else if (/^\d+\s*-\s*\d+$/.test(token)) {
      const parts = token.split('-').map((p) => Number(p.trim()));
      const start = parts[0];
      const end = parts[1];
      if (start < 1 || end < 1 || start > maxPages || end > maxPages) {
        return {
          pages: [],
          error: `Range ${start}-${end} exceeds uploaded total (${maxPages} ${maxPages === 1 ? 'page' : 'pages'}).`,
        };
      }
      if (start > end) {
        return {
          pages: [],
          error: `Invalid range ${start}-${end}: start page must be less than or equal to end page.`,
        };
      }
      for (let p = start; p <= end; p++) {
        pageSet.add(p);
      }
    } else {
      return {
        pages: [],
        error: `Invalid page expression "${token}". Use numbers like 1, 3, 5 or ranges like 1-10.`,
      };
    }
  }

  const pages = Array.from(pageSet).sort((a, b) => a - b);
  return { pages, error: null };
}

export function formatCurrency(amount: number): string {
  const symbol = PRICING_CONFIG.currencySymbol;
  const formatted = Number.isInteger(amount) ? amount.toString() : amount.toFixed(2);
  return `${symbol}${formatted}`;
}

export function calculatePrintPrice(input: PriceCalculationInput): PriceCalculationResult {
  const copies = Math.max(1, Math.min(100, Math.floor(input.copies || 1)));
  const sourcePages = Math.max(0, Math.floor(input.totalSourcePages || 0));
  const symbol = PRICING_CONFIG.currencySymbol;

  if (sourcePages === 0) {
    return {
      mode: input.mode,
      currencySymbol: symbol,
      pagesToPrint: 0,
      physicalSheetsPerCopy: 0,
      totalPhysicalSheets: 0,
      copies,
      subtotalPerCopy: 0,
      totalPrice: 0,
      breakdown: [],
    };
  }

  const breakdown: PriceBreakdownLine[] = [];
  let pagesToPrint = sourcePages;
  let physicalSheetsPerCopy = 0;
  let subtotalPerCopy = 0;

  if (input.mode === 'single_side') {
    pagesToPrint = sourcePages;
    physicalSheetsPerCopy = sourcePages;
    const rate = PRICING_CONFIG.singleSide.pricePerPage;
    subtotalPerCopy = physicalSheetsPerCopy * rate;
    breakdown.push({
      label: 'Single-Side A4 Print',
      detail: `${physicalSheetsPerCopy} ${physicalSheetsPerCopy === 1 ? 'page' : 'pages'} × ${formatCurrency(rate)}`,
      amount: subtotalPerCopy,
    });
  } else if (input.mode === 'double_side') {
    pagesToPrint = sourcePages;
    const fullDuplexSheets = Math.floor(sourcePages / 2);
    const oddPages = sourcePages % 2;
    physicalSheetsPerCopy = fullDuplexSheets + oddPages;

    if (fullDuplexSheets > 0) {
      const rate = PRICING_CONFIG.doubleSide.pricePerSheet;
      const cost = fullDuplexSheets * rate;
      subtotalPerCopy += cost;
      breakdown.push({
        label: 'Double-Side A4 Sheets',
        detail: `${fullDuplexSheets} ${fullDuplexSheets === 1 ? 'sheet' : 'sheets'} × ${formatCurrency(rate)}`,
        amount: cost,
      });
    }

    if (oddPages > 0) {
      const oddRate = PRICING_CONFIG.doubleSide.oddTrailingPagePrice;
      const oddCost = oddPages * oddRate;
      subtotalPerCopy += oddCost;
      breakdown.push({
        label: 'Remaining Single-Side Sheet',
        detail: `1 sheet × ${formatCurrency(oddRate)}`,
        amount: oddCost,
      });
    }
  } else if (input.mode === 'custom_pages') {
    pagesToPrint = Math.max(0, Math.min(sourcePages, Math.floor(input.customPagesCount ?? 0)));
    if (input.customDuplex) {
      const fullDuplexSheets = Math.floor(pagesToPrint / 2);
      const oddPages = pagesToPrint % 2;
      physicalSheetsPerCopy = fullDuplexSheets + oddPages;

      if (fullDuplexSheets > 0) {
        const rate = PRICING_CONFIG.customPages.doubleSidePricePerSheet;
        const cost = fullDuplexSheets * rate;
        subtotalPerCopy += cost;
        breakdown.push({
          label: 'Custom Pages (Double-Side)',
          detail: `${fullDuplexSheets} ${fullDuplexSheets === 1 ? 'sheet' : 'sheets'} × ${formatCurrency(rate)}`,
          amount: cost,
        });
      }
      if (oddPages > 0) {
        const oddRate = PRICING_CONFIG.customPages.oddTrailingPagePrice;
        subtotalPerCopy += oddRate;
        breakdown.push({
          label: 'Remaining Custom Sheet',
          detail: `1 sheet × ${formatCurrency(oddRate)}`,
          amount: oddRate,
        });
      }
    } else {
      physicalSheetsPerCopy = pagesToPrint;
      const rate = PRICING_CONFIG.customPages.singleSidePricePerPage;
      subtotalPerCopy = pagesToPrint * rate;
      if (pagesToPrint > 0) {
        breakdown.push({
          label: 'Custom Pages (Single-Side)',
          detail: `${pagesToPrint} ${pagesToPrint === 1 ? 'page' : 'pages'} × ${formatCurrency(rate)}`,
          amount: subtotalPerCopy,
        });
      }
    }
  } else if (input.mode === 'micro_print') {
    pagesToPrint = sourcePages;
    const itemsPerSheet = Math.max(1, PRICING_CONFIG.microPrint.itemsPerSheet);
    physicalSheetsPerCopy = Math.ceil(pagesToPrint / itemsPerSheet);
    const rate = PRICING_CONFIG.microPrint.pricePerSheet;
    subtotalPerCopy = physicalSheetsPerCopy * rate;
    breakdown.push({
      label: `Micro Print (${itemsPerSheet} items / A4 sheet)`,
      detail: `${physicalSheetsPerCopy} A4 ${physicalSheetsPerCopy === 1 ? 'sheet' : 'sheets'} × ${formatCurrency(rate)}`,
      amount: subtotalPerCopy,
    });
  }

  if (copies > 1 && subtotalPerCopy > 0) {
    breakdown.push({
      label: 'Multiple Copies Multiplier',
      detail: `${copies} copies × ${formatCurrency(subtotalPerCopy)}`,
      amount: subtotalPerCopy * copies,
    });
  }

  const totalPhysicalSheets = physicalSheetsPerCopy * copies;
  const totalPrice = Number((subtotalPerCopy * copies).toFixed(2));

  return {
    mode: input.mode,
    currencySymbol: symbol,
    pagesToPrint,
    physicalSheetsPerCopy,
    totalPhysicalSheets,
    copies,
    subtotalPerCopy: Number(subtotalPerCopy.toFixed(2)),
    totalPrice,
    breakdown,
  };
}
