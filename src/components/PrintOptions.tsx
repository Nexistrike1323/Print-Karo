import React from 'react';
import { Minus, Plus } from 'lucide-react';
import { PRICING_CONFIG } from '../config/pricing.ts';
import {
  formatCurrency,
  parsePageRanges,
  type PriceCalculationResult,
  type PrintMode,
} from '../services/priceCalculator.ts';
import type { MicroPrintPackage, SourcePageRef } from '../utils/documentProcessor.ts';
import { MicroPrint } from './MicroPrint.tsx';

interface PrintOptionsProps {
  sourcePages: SourcePageRef[];
  mode: PrintMode;
  onModeChange: (mode: PrintMode) => void;
  customRange: string;
  onCustomRangeChange: (value: string) => void;
  customDuplex: boolean;
  onCustomDuplexChange: (duplex: boolean) => void;
  copies: number;
  onCopiesChange: (copies: number) => void;
  priceResult: PriceCalculationResult;
  microPrintPackage: MicroPrintPackage | null;
  microPrintLoading: boolean;
  microPrintError: string | null;
  onBack: () => void;
  onNext: () => void;
}

export const PrintOptions: React.FC<PrintOptionsProps> = ({
  sourcePages,
  mode,
  onModeChange,
  customRange,
  onCustomRangeChange,
  customDuplex,
  onCustomDuplexChange,
  copies,
  onCopiesChange,
  priceResult,
  microPrintPackage,
  microPrintLoading,
  microPrintError,
  onBack,
  onNext,
}) => {
  const totalPages = sourcePages.length;
  const parsedCustom =
    mode === 'custom_pages'
      ? parsePageRanges(customRange, totalPages)
      : { pages: [], error: null };

  const canProceed =
    totalPages > 0 &&
    (mode !== 'custom_pages' ||
      (parsedCustom.error === null && parsedCustom.pages.length > 0)) &&
    (mode !== 'micro_print' ||
      (!microPrintLoading && microPrintError === null && microPrintPackage !== null));

  const primaryOptions: Array<{
    id: PrintMode;
    title: string;
    description: string;
    rateText: string;
    selectedClasses: string;
    rateColor: string;
    radioBorder: string;
  }> = [
    {
      id: 'single_side',
      title: 'Option 1: Single-Side Print',
      description: 'Print on one side of each A4 sheet.',
      rateText: `${formatCurrency(PRICING_CONFIG.singleSide.pricePerPage)} / page`,
      selectedClasses: 'border-blue-600 bg-gradient-to-br from-blue-50 to-sky-50',
      rateColor: 'text-blue-700',
      radioBorder: 'border-blue-600',
    },
    {
      id: 'double_side',
      title: 'Option 2: Double-Side Print',
      description: 'Print on both sides of each A4 sheet.',
      rateText: `${formatCurrency(PRICING_CONFIG.doubleSide.pricePerSheet)} / A4 sheet`,
      selectedClasses: 'border-emerald-600 bg-gradient-to-br from-emerald-50 to-teal-50',
      rateColor: 'text-emerald-700',
      radioBorder: 'border-emerald-600',
    },
    {
      id: 'custom_pages',
      title: 'Option 3: Custom Pages',
      description: 'Enter specific page numbers (1, 3, 5, 8) or page ranges (1-10).',
      rateText: `Starts from ${formatCurrency(
        customDuplex
          ? PRICING_CONFIG.customPages.doubleSidePricePerSheet
          : PRICING_CONFIG.customPages.singleSidePricePerPage
      )} / ${customDuplex ? 'sheet' : 'page'}`,
      selectedClasses: 'border-amber-500 bg-gradient-to-br from-amber-50 to-orange-50',
      rateColor: 'text-amber-700',
      radioBorder: 'border-amber-600',
    },
  ];

  return (
    <section aria-labelledby="options-heading" className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="options-heading"
          className="text-xl font-bold tracking-tight text-slate-900"
        >
          Select Printing Option
        </h2>
        <p className="text-sm font-medium text-indigo-700 tabular-nums">
          Uploaded content: {totalPages} {totalPages === 1 ? 'page' : 'pages'}
        </p>
      </div>

      {/* Three Primary Printing Options */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {primaryOptions.map((option) => {
          const isSelected = mode === option.id;
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => onModeChange(option.id)}
              aria-pressed={isSelected}
              className={`flex flex-col justify-between rounded-2xl border-2 p-5 text-left transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                isSelected
                  ? option.selectedClasses
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <span className="text-base font-bold text-slate-900">
                    {option.title}
                  </span>
                  <span
                    className={`mt-1 h-4 w-4 shrink-0 rounded-full border ${
                      isSelected
                        ? `border-4 ${option.radioBorder} bg-white`
                        : 'border-slate-300 bg-white'
                    }`}
                    aria-hidden="true"
                  />
                </div>
                <p className="mt-2 text-sm text-slate-600">{option.description}</p>
              </div>
              <p className={`mt-4 font-mono text-sm font-semibold tabular-nums ${option.rateColor}`}>
                {option.rateText}
              </p>
            </button>
          );
        })}
      </div>

      {/* Custom Pages Input */}
      {mode === 'custom_pages' && (
        <div className="rounded-2xl border border-amber-200 bg-white p-5 space-y-4 shadow-xs">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:items-start">
            <div>
              <label
                htmlFor="custom-pages-input"
                className="block text-sm font-semibold text-slate-900"
              >
                Page Numbers or Ranges (1 to {totalPages})
              </label>
              <input
                id="custom-pages-input"
                type="text"
                value={customRange}
                onChange={(e) => onCustomRangeChange(e.target.value)}
                placeholder="Example: 1, 3, 5, 8 or 1-10"
                className="mt-2 w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 font-mono text-sm text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none"
              />
              {parsedCustom.error ? (
                <p role="alert" className="mt-2 text-xs font-medium text-red-600">
                  {parsedCustom.error}
                </p>
              ) : (
                <p className="mt-2 text-xs text-slate-600 tabular-nums">
                  Selected {parsedCustom.pages.length}{' '}
                  {parsedCustom.pages.length === 1 ? 'page' : 'pages'}:{' '}
                  <span className="font-mono font-medium text-slate-900">
                    {parsedCustom.pages.slice(0, 12).join(', ')}
                    {parsedCustom.pages.length > 12 ? '...' : ''}
                  </span>
                </p>
              )}
            </div>

            <div>
              <span className="block text-sm font-semibold text-slate-900">
                Sheet Side for Custom Pages
              </span>
              <div className="mt-2 inline-flex rounded-xl border border-slate-200 bg-slate-100 p-1">
                <button
                  type="button"
                  onClick={() => onCustomDuplexChange(false)}
                  className={`rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    !customDuplex
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Single-Side
                </button>
                <button
                  type="button"
                  onClick={() => onCustomDuplexChange(true)}
                  className={`rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    customDuplex
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Double-Side
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Separate Micro Print Option (9 items per A4 sheet) */}
      <div className="border-t border-slate-200 pt-5">
        <button
          type="button"
          onClick={() => onModeChange('micro_print')}
          aria-pressed={mode === 'micro_print'}
          className={`flex w-full flex-col justify-between gap-4 rounded-2xl border-2 p-5 text-left transition-colors duration-150 sm:flex-row sm:items-center cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
            mode === 'micro_print'
              ? 'border-indigo-600 bg-gradient-to-r from-indigo-50 via-blue-50 to-violet-50'
              : 'border-slate-200 bg-white hover:border-indigo-300'
          }`}
        >
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <span className="text-base font-bold text-slate-900">
                Micro Print ({PRICING_CONFIG.microPrint.itemsPerSheet} pictures / pages per A4 sheet)
              </span>
            </div>
            <p className="text-sm text-slate-600">
              Fast automatic 3×3 A4 layout: arranges all {totalPages} uploaded{' '}
              {totalPages === 1 ? 'item' : 'items'} into 9 equally sized sections per sheet
              with consistent spacing and original aspect ratios.
            </p>
          </div>
          <div className="flex items-center gap-4 shrink-0">
            <span className="font-mono text-sm font-semibold text-indigo-700 tabular-nums">
              {formatCurrency(PRICING_CONFIG.microPrint.pricePerSheet)} / A4 sheet
            </span>
            <span
              className={`h-4 w-4 shrink-0 rounded-full border ${
                mode === 'micro_print'
                  ? 'border-4 border-indigo-600 bg-white'
                  : 'border-slate-300 bg-white'
              }`}
              aria-hidden="true"
            />
          </div>
        </button>

        {mode === 'micro_print' && (
          <div className="mt-4">
            <MicroPrint
              totalItems={totalPages}
              microPrintPackage={microPrintPackage}
              loading={microPrintLoading}
              error={microPrintError}
            />
          </div>
        )}
      </div>

      {/* Copies + Live Price Calculation */}
      <div className="grid grid-cols-1 gap-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs md:grid-cols-2 md:items-start">
        <div>
          <label
            htmlFor="copies-input"
            className="block text-sm font-semibold text-slate-900"
          >
            Number of Copies
          </label>
          <div className="mt-2 inline-flex items-center rounded-xl border border-slate-300 bg-white">
            <button
              type="button"
              onClick={() => onCopiesChange(Math.max(1, copies - 1))}
              aria-label="Decrease copies"
              className="flex h-10 w-10 items-center justify-center text-slate-700 hover:bg-slate-100 rounded-l-xl cursor-pointer"
            >
              <Minus className="h-4 w-4" aria-hidden="true" />
            </button>
            <input
              id="copies-input"
              type="number"
              min={1}
              max={100}
              value={copies}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (Number.isFinite(val)) {
                  onCopiesChange(Math.max(1, Math.min(100, Math.floor(val))));
                }
              }}
              className="h-10 w-16 border-x border-slate-300 text-center font-mono text-sm font-semibold text-slate-900 tabular-nums focus:outline-none"
            />
            <button
              type="button"
              onClick={() => onCopiesChange(Math.min(100, copies + 1))}
              aria-label="Increase copies"
              className="flex h-10 w-10 items-center justify-center text-slate-700 hover:bg-slate-100 rounded-r-xl cursor-pointer"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p className="mt-2 text-xs font-medium text-slate-600 tabular-nums">
            Physical A4 sheets needed: {priceResult.totalPhysicalSheets}{' '}
            {priceResult.totalPhysicalSheets === 1 ? 'sheet' : 'sheets'}
          </p>
        </div>

        <div className="space-y-2 border-t border-slate-200 pt-4 md:border-t-0 md:border-l md:pl-5 md:pt-0">
          <div className="text-sm font-semibold text-slate-900">Price Breakdown</div>
          {priceResult.breakdown.length > 0 ? (
            <ul className="space-y-1.5 text-sm">
              {priceResult.breakdown.map((line) => (
                <li
                  key={line.label}
                  className="flex items-center justify-between gap-4 text-slate-600"
                >
                  <span>
                    {line.label}{' '}
                    <span className="text-xs text-slate-500">({line.detail})</span>
                  </span>
                  <span className="font-mono font-semibold text-slate-900 tabular-nums">
                    {formatCurrency(line.amount)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-500">Enter valid pages to calculate price.</p>
          )}
          <div className="flex items-center justify-between border-t border-slate-200 pt-2.5 text-base font-bold text-slate-900">
            <span>Total Price</span>
            <span className="font-mono text-xl text-blue-600 tabular-nums">
              {formatCurrency(priceResult.totalPrice)}
            </span>
          </div>
        </div>
      </div>

      {/* Back and Next */}
      <div className="flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-slate-300 bg-white px-6 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Back
        </button>

        <button
          type="button"
          disabled={!canProceed}
          onClick={onNext}
          className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:from-blue-700 hover:to-indigo-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Next
        </button>
      </div>
    </section>
  );
};
