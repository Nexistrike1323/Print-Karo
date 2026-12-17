/**
 * PURAVI GRAPHICS (Print Karo) — Pricing Configuration
 *
 * Edit the values in this file to update shop printing prices.
 * Both the student interface and backend order validation read directly from this file.
 */

export interface PricingConfig {
  currencySymbol: string;
  currencyCode: string;
  singleSide: {
    pricePerPage: number;
  };
  doubleSide: {
    pricePerSheet: number;
    oddTrailingPagePrice: number;
  };
  customPages: {
    singleSidePricePerPage: number;
    doubleSidePricePerSheet: number;
    oddTrailingPagePrice: number;
  };
  microPrint: {
    itemsPerSheet: number;
    pricePerSheet: number;
  };
}

export const PRICING_CONFIG: PricingConfig = {
  currencySymbol: '₹',
  currencyCode: 'INR',

  // Option 1: Single-Side Print (₹5 per page / A4 sheet)
  singleSide: {
    pricePerPage: 5,
  },

  // Option 2: Double-Side Print (₹5 per A4 sheet)
  doubleSide: {
    pricePerSheet: 5,
    oddTrailingPagePrice: 5,
  },

  // Option 3: Custom Pages (starts from ₹5 per page / sheet)
  customPages: {
    singleSidePricePerPage: 5,
    doubleSidePricePerSheet: 5,
    oddTrailingPagePrice: 5,
  },

  // Option 4: Micro Print (9 equally sized items per A4 sheet, ₹10 per A4 page)
  microPrint: {
    itemsPerSheet: 9,
    pricePerSheet: 10,
  },
};
