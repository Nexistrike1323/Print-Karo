import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Printer } from 'lucide-react';
import { PRICING_CONFIG } from '../config/pricing.ts';
import {
  formatCurrency,
  type PriceCalculationResult,
  type PrintMode,
} from '../services/priceCalculator.ts';
import type { AssignmentDecision } from '../services/printService.ts';
import {
  renderSourcePageDataUrl,
  type MicroPrintPackage,
  type SourcePageRef,
} from '../utils/documentProcessor.ts';

interface PreviewProps {
  mode: PrintMode;
  customDuplex: boolean;
  selectedPages: SourcePageRef[];
  microPrintPackage: MicroPrintPackage | null;
  priceResult: PriceCalculationResult;
  assignment: AssignmentDecision | null;
  selectedPrinterName: string | null;
  isSubmitting: boolean;
  submitError: string | null;
  onBack: () => void;
  onConfirmPrint: () => void;
}

interface PhysicalSheetDescriptor {
  sheetNumber: number;
  frontPage: SourcePageRef;
  backPage: SourcePageRef | null;
}

function getModeLabel(mode: PrintMode, customDuplex: boolean): string {
  switch (mode) {
    case 'single_side':
      return 'Single-Side Print';
    case 'double_side':
      return 'Double-Side Print';
    case 'custom_pages':
      return customDuplex ? 'Custom Pages (Double-Side)' : 'Custom Pages (Single-Side)';
    case 'micro_print':
      return `Micro Print (${PRICING_CONFIG.microPrint.itemsPerSheet} items per A4)`;
  }
}

export const Preview: React.FC<PreviewProps> = ({
  mode,
  customDuplex,
  selectedPages,
  microPrintPackage,
  priceResult,
  assignment,
  selectedPrinterName,
  isSubmitting,
  submitError,
  onBack,
  onConfirmPrint,
}) => {
  const [sheetIndex, setSheetIndex] = useState(0);
  const [frontPreviewUrl, setFrontPreviewUrl] = useState<string | null>(null);
  const [backPreviewUrl, setBackPreviewUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const isDuplex = mode === 'double_side' || (mode === 'custom_pages' && customDuplex);

  const physicalSheets = useMemo<PhysicalSheetDescriptor[]>(() => {
    if (mode === 'micro_print') return [];
    const sheets: PhysicalSheetDescriptor[] = [];
    if (isDuplex) {
      for (let i = 0; i < selectedPages.length; i += 2) {
        sheets.push({
          sheetNumber: sheets.length + 1,
          frontPage: selectedPages[i],
          backPage: selectedPages[i + 1] ?? null,
        });
      }
    } else {
      for (let i = 0; i < selectedPages.length; i++) {
        sheets.push({
          sheetNumber: i + 1,
          frontPage: selectedPages[i],
          backPage: null,
        });
      }
    }
    return sheets;
  }, [mode, isDuplex, selectedPages]);

  const totalPreviewSheets =
    mode === 'micro_print'
      ? microPrintPackage?.sheets.length ?? 0
      : physicalSheets.length;

  const safeSheetIndex = Math.max(0, Math.min(sheetIndex, Math.max(0, totalPreviewSheets - 1)));

  useEffect(() => {
    setSheetIndex(0);
  }, [mode, selectedPages.length]);

  useEffect(() => {
    if (mode === 'micro_print') return;
    const sheet = physicalSheets[safeSheetIndex];
    if (!sheet) {
      setFrontPreviewUrl(null);
      setBackPreviewUrl(null);
      return;
    }

    let cancelled = false;
    setPreviewLoading(true);

    Promise.all([
      renderSourcePageDataUrl(sheet.frontPage, 1.25),
      sheet.backPage ? renderSourcePageDataUrl(sheet.backPage, 1.25) : Promise.resolve(null),
    ])
      .then(([frontUrl, backUrl]) => {
        if (!cancelled) {
          setFrontPreviewUrl(frontUrl);
          setBackPreviewUrl(backUrl);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFrontPreviewUrl(null);
          setBackPreviewUrl(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setPreviewLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [mode, physicalSheets, safeSheetIndex]);

  const activeMicroSheet =
    mode === 'micro_print' && microPrintPackage
      ? microPrintPackage.sheets[safeSheetIndex]
      : null;

  const activeStandardSheet =
    mode !== 'micro_print' ? physicalSheets[safeSheetIndex] : null;

  const allOffline = assignment?.allOffline ?? false;

  return (
    <section aria-labelledby="preview-heading" className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2
          id="preview-heading"
          className="text-xl font-bold tracking-tight text-slate-900"
        >
          Final A4 Sheet Preview &amp; Confirmation
        </h2>
        <p className="text-sm font-medium text-indigo-700 tabular-nums">
          {priceResult.physicalSheetsPerCopy} A4{' '}
          {priceResult.physicalSheetsPerCopy === 1 ? 'sheet' : 'sheets'} per copy
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
        {/* Left: Final A4 Sheet Preview */}
        <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-7">
          <div className="mb-4 flex items-center justify-between gap-3">
            <span className="text-sm font-bold text-slate-900">
              A4 Sheet Preview
            </span>

            {totalPreviewSheets > 1 && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={safeSheetIndex === 0}
                  onClick={() => setSheetIndex(Math.max(0, safeSheetIndex - 1))}
                  aria-label="Previous A4 sheet"
                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <span className="font-mono text-xs font-semibold text-slate-700 tabular-nums whitespace-nowrap">
                  Sheet {safeSheetIndex + 1} of {totalPreviewSheets}
                </span>
                <button
                  type="button"
                  disabled={safeSheetIndex >= totalPreviewSheets - 1}
                  onClick={() =>
                    setSheetIndex(Math.min(totalPreviewSheets - 1, safeSheetIndex + 1))
                  }
                  aria-label="Next A4 sheet"
                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>

          {mode === 'micro_print' && activeMicroSheet ? (
            <div className="mx-auto max-w-[360px] rounded-xl border border-indigo-200 bg-indigo-50/40 p-2 shadow-xs">
              <img
                src={activeMicroSheet.previewDataUrl}
                alt={`Final Micro Print A4 Sheet ${activeMicroSheet.sheetNumber}`}
                referrerPolicy="no-referrer"
                className="block w-full aspect-[210/297] object-contain bg-white"
              />
            </div>
          ) : previewLoading ? (
            <div className="mx-auto flex aspect-[210/297] max-w-[360px] items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-sm text-slate-500">
              Rendering A4 preview...
            </div>
          ) : activeStandardSheet ? (
            <div
              className={`grid gap-4 ${
                activeStandardSheet.backPage
                  ? 'grid-cols-1 sm:grid-cols-2'
                  : 'grid-cols-1 max-w-[360px] mx-auto'
              }`}
            >
              <div className="space-y-1.5">
                <p className="text-center text-xs font-semibold text-slate-600 tabular-nums">
                  {isDuplex ? 'Front Side' : 'A4 Sheet'} (Page{' '}
                  {activeStandardSheet.frontPage.globalPageNumber})
                </p>
                <div className="rounded-xl border border-slate-300 bg-white p-2 shadow-xs">
                  {frontPreviewUrl ? (
                    <img
                      src={frontPreviewUrl}
                      alt={`A4 Sheet ${activeStandardSheet.sheetNumber} Front`}
                      referrerPolicy="no-referrer"
                      className="block w-full aspect-[210/297] object-contain bg-white"
                    />
                  ) : (
                    <div className="flex aspect-[210/297] items-center justify-center text-xs text-slate-400">
                      Preview unavailable
                    </div>
                  )}
                </div>
              </div>

              {activeStandardSheet.backPage && (
                <div className="space-y-1.5">
                  <p className="text-center text-xs font-semibold text-slate-600 tabular-nums">
                    Back Side (Page {activeStandardSheet.backPage.globalPageNumber})
                  </p>
                  <div className="rounded-xl border border-slate-300 bg-white p-2 shadow-xs">
                    {backPreviewUrl ? (
                      <img
                        src={backPreviewUrl}
                        alt={`A4 Sheet ${activeStandardSheet.sheetNumber} Back`}
                        referrerPolicy="no-referrer"
                        className="block w-full aspect-[210/297] object-contain bg-white"
                      />
                    ) : (
                      <div className="flex aspect-[210/297] items-center justify-center text-xs text-slate-400">
                        Preview unavailable
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </div>

        {/* Right: Order Summary, Selected Printer & Actions */}
        <div className="space-y-5 lg:col-span-5">
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
            <h3 className="text-base font-bold text-slate-900">Print Summary</h3>

            <dl className="space-y-2.5 text-sm">
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-600">Selected Printer</dt>
                <dd className="font-semibold text-slate-900 text-right">
                  {selectedPrinterName ?? 'Auto-Assign'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-600">Printing Mode</dt>
                <dd className="font-semibold text-slate-900 text-right">
                  {getModeLabel(mode, customDuplex)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-600">Total Pages</dt>
                <dd className="font-mono font-semibold text-slate-900 tabular-nums">
                  {priceResult.pagesToPrint}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-600">Physical A4 Sheets</dt>
                <dd className="font-mono font-semibold text-slate-900 tabular-nums">
                  {priceResult.totalPhysicalSheets}
                  {priceResult.copies > 1
                    ? ` (${priceResult.physicalSheetsPerCopy} × ${priceResult.copies})`
                    : ''}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-slate-600">Number of Copies</dt>
                <dd className="font-mono font-semibold text-slate-900 tabular-nums">
                  {priceResult.copies}
                </dd>
              </div>
            </dl>

            <div className="border-t border-slate-200 pt-3 space-y-1.5">
              {priceResult.breakdown.map((line) => (
                <div
                  key={line.label}
                  className="flex items-center justify-between gap-4 text-xs text-slate-600"
                >
                  <span>
                    {line.label} ({line.detail})
                  </span>
                  <span className="font-mono font-medium tabular-nums text-slate-900">
                    {formatCurrency(line.amount)}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between border-t border-slate-200 pt-3">
              <span className="text-base font-bold text-slate-900">Final Price</span>
              <span className="font-mono text-2xl font-bold text-blue-600 tabular-nums">
                {formatCurrency(priceResult.totalPrice)}
              </span>
            </div>
          </div>

          {assignment && (
            <div
              className={`rounded-2xl border p-4 text-sm ${
                assignment.allOffline
                  ? 'border-red-200 bg-red-50 text-red-800'
                  : assignment.queued
                    ? 'border-amber-200 bg-amber-50 text-amber-900'
                    : 'border-blue-200 bg-blue-50 text-blue-950'
              }`}
            >
              <div className="flex items-start gap-3">
                <Printer className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div>
                  <p className="font-semibold">{assignment.notificationMessage}</p>
                  <p className="mt-1 text-xs opacity-85">
                    Availability is rechecked and reserved when you confirm.
                  </p>
                </div>
              </div>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-700"
            >
              {submitError}
            </div>
          )}

          <div className="flex items-center justify-between gap-4">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onBack}
              className="inline-flex min-h-[48px] items-center justify-center rounded-xl border border-slate-300 bg-white px-6 py-3 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Back
            </button>

            <button
              type="button"
              disabled={isSubmitting || allOffline}
              onClick={onConfirmPrint}
              className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 px-6 py-3 text-sm font-bold text-white shadow-xs transition-colors hover:from-emerald-700 hover:to-teal-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isSubmitting ? 'Submitting to Queue...' : 'CONFIRM & PRINT'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};
