/**
 * PURAVI GRAPHICS — Pricing Configuration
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

  // Option 1: Single-Side Print (1 page per A4 sheet)
  singleSide: {
    pricePerPage: 2,
  },

  // Option 2: Double-Side Print (up to 2 pages per A4 sheet, back-to-back)
  doubleSide: {
    pricePerSheet: 3,
    oddTrailingPagePrice: 2,
  },

  // Option 3: Custom Pages (specific page numbers or ranges like 1, 3, 5, 8 or 1-10)
  customPages: {
    singleSidePricePerPage: 2,
    doubleSidePricePerSheet: 3,
    oddTrailingPagePrice: 2,
  },

  // Option 4: Micro Print (9 equally sized items automatically arranged per A4 sheet)
  microPrint: {
    itemsPerSheet: 9,
    pricePerSheet: 10,
  },
};
