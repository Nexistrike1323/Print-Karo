import React, { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { PRICING_CONFIG } from '../config/pricing.ts';
import type { MicroPrintPackage } from '../utils/documentProcessor.ts';

interface MicroPrintProps {
  totalItems: number;
  microPrintPackage: MicroPrintPackage | null;
  loading: boolean;
  error: string | null;
}

export const MicroPrint: React.FC<MicroPrintProps> = ({
  totalItems,
  microPrintPackage,
  loading,
  error,
}) => {
  const [sheetIndex, setSheetIndex] = useState(0);
  const itemsPerSheet = PRICING_CONFIG.microPrint.itemsPerSheet;
  const expectedSheets = Math.ceil(totalItems / itemsPerSheet);

  if (loading) {
    return (
      <div className="rounded-2xl border border-indigo-200 bg-indigo-50/70 p-6 text-center">
        <p className="text-sm font-semibold text-indigo-950">
          Arranging {totalItems} {totalItems === 1 ? 'item' : 'items'} into{' '}
          {expectedSheets} A4 {expectedSheets === 1 ? 'sheet' : 'sheets'} ({itemsPerSheet} per sheet)...
        </p>
        <p className="mt-1 text-xs text-indigo-700">
          Building crisp 3×3 A4 layout while preserving aspect ratios.
        </p>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700"
      >
        {error}
      </div>
    );
  }

  if (!microPrintPackage || microPrintPackage.sheets.length === 0) {
    return null;
  }

  const safeIndex = Math.min(sheetIndex, microPrintPackage.sheets.length - 1);
  const activeSheet = microPrintPackage.sheets[safeIndex];

  return (
    <div className="rounded-2xl border border-indigo-200 bg-indigo-50/50 p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-indigo-950">
            Generated Micro Print A4 Layout (9 per Sheet)
          </h3>
          <p className="text-xs text-indigo-800 tabular-nums">
            {microPrintPackage.totalItems} {microPrintPackage.totalItems === 1 ? 'item' : 'items'} arranged across{' '}
            {microPrintPackage.totalSheets} A4{' '}
            {microPrintPackage.totalSheets === 1 ? 'sheet' : 'sheets'} ·{' '}
            {microPrintPackage.itemsPerSheet} equally sized slots per sheet
          </p>
        </div>

        {microPrintPackage.sheets.length > 1 && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safeIndex === 0}
              onClick={() => setSheetIndex(Math.max(0, safeIndex - 1))}
              aria-label="Previous generated A4 sheet"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-indigo-200 bg-white text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <span className="font-mono text-xs font-semibold text-indigo-900 tabular-nums whitespace-nowrap">
              Sheet {activeSheet.sheetNumber} of {microPrintPackage.totalSheets}
            </span>
            <button
              type="button"
              disabled={safeIndex >= microPrintPackage.sheets.length - 1}
              onClick={() =>
                setSheetIndex(Math.min(microPrintPackage.sheets.length - 1, safeIndex + 1))
              }
              aria-label="Next generated A4 sheet"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-indigo-200 bg-white text-indigo-700 hover:bg-indigo-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      <div className="mx-auto max-w-[340px] rounded-xl border border-indigo-200 bg-white p-2 shadow-xs">
        <img
          src={activeSheet.previewDataUrl}
          alt={`Micro Print A4 Sheet ${activeSheet.sheetNumber} containing ${activeSheet.itemCount} items`}
          referrerPolicy="no-referrer"
          className="block w-full aspect-[210/297] object-contain bg-white"
        />
      </div>

      <p className="text-center text-xs font-medium text-indigo-800 tabular-nums">
        A4 Sheet {activeSheet.sheetNumber} · {activeSheet.itemCount}{' '}
        {activeSheet.itemCount === 1 ? 'item' : 'items'} placed with equal sizing
      </p>
    </div>
  );
};
