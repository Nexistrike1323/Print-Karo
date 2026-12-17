import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, Printer } from 'lucide-react';
import { Preview } from './components/Preview.tsx';
import { PrinterSetup } from './components/PrinterSetup.tsx';
import { PrintOptions } from './components/PrintOptions.tsx';
import { Upload } from './components/Upload.tsx';
import {
  calculatePrintPrice,
  formatCurrency,
  parsePageRanges,
  type PrintMode,
} from './services/priceCalculator.ts';
import {
  fetchJobStatus,
  fetchMachinesStatus,
  submitPrintJob,
  type AssignmentDecision,
  type MachineId,
  type MachineInfo,
  type PrintJobInfo,
} from './services/printService.ts';
import {
  buildSourcePageList,
  generateMicroPrintPackage,
  type MicroPrintPackage,
  type SourcePageRef,
  type UploadedDocumentFile,
} from './utils/documentProcessor.ts';

type WorkflowStep = 'setup' | 'upload' | 'options' | 'preview' | 'status';

function getJobStatusTone(status: PrintJobInfo['status']): string {
  switch (status) {
    case 'Waiting':
      return 'border-amber-200 bg-amber-50 text-amber-900';
    case 'Printing':
      return 'border-blue-200 bg-blue-50 text-blue-950';
    case 'Completed':
      return 'border-emerald-200 bg-emerald-50 text-emerald-900';
    case 'Failed':
      return 'border-red-200 bg-red-50 text-red-900';
  }
}

export default function App() {
  const [step, setStep] = useState<WorkflowStep>('setup');
  const [uploadedFiles, setUploadedFiles] = useState<UploadedDocumentFile[]>([]);
  const [mode, setMode] = useState<PrintMode>('single_side');
  const [customRange, setCustomRange] = useState<string>('');
  const [customDuplex, setCustomDuplex] = useState<boolean>(false);
  const [copies, setCopies] = useState<number>(1);

  const [microPrintPackage, setMicroPrintPackage] = useState<MicroPrintPackage | null>(null);
  const [microPrintLoading, setMicroPrintLoading] = useState<boolean>(false);
  const [microPrintError, setMicroPrintError] = useState<string | null>(null);

  const [machines, setMachines] = useState<MachineInfo[]>([
    { id: 'machine-1', name: 'Xerox Machine 1', status: 'Available', activeJobId: null, completedJobs: 0 },
    { id: 'machine-2', name: 'Xerox Machine 2', status: 'Available', activeJobId: null, completedJobs: 0 },
  ]);
  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>('machine-1');
  const [assignment, setAssignment] = useState<AssignmentDecision | null>(null);
  const [serviceUnavailable, setServiceUnavailable] = useState<boolean>(false);

  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => crypto.randomUUID());
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const [activeJob, setActiveJob] = useState<PrintJobInfo | null>(null);
  const [submittedJobs, setSubmittedJobs] = useState<PrintJobInfo[]>([]);

  const sourcePages = useMemo(
    () => buildSourcePageList(uploadedFiles),
    [uploadedFiles]
  );

  // Initialize default custom range when files change
  useEffect(() => {
    if (sourcePages.length > 0 && !customRange.trim()) {
      setCustomRange(sourcePages.length === 1 ? '1' : `1-${sourcePages.length}`);
    }
  }, [sourcePages.length, customRange]);

  // Reset confirmation idempotency key whenever order configuration changes
  useEffect(() => {
    setIdempotencyKey(crypto.randomUUID());
    setSubmitError(null);
  }, [uploadedFiles, mode, customRange, customDuplex, copies, selectedMachineId]);

  // Automatically generate 9-items-per-A4 Micro Print sheets when Micro Print is selected
  useEffect(() => {
    if (mode !== 'micro_print' || sourcePages.length === 0) {
      setMicroPrintPackage(null);
      setMicroPrintLoading(false);
      setMicroPrintError(null);
      return;
    }

    let cancelled = false;
    setMicroPrintLoading(true);
    setMicroPrintError(null);

    generateMicroPrintPackage(sourcePages)
      .then((pkg) => {
        if (!cancelled) {
          setMicroPrintPackage(pkg);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMicroPrintError(
            err instanceof Error ? err.message : 'Unable to generate Micro Print A4 layout.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setMicroPrintLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [mode, sourcePages]);

  const parsedCustomPages = useMemo(() => {
    if (mode !== 'custom_pages') return null;
    return parsePageRanges(customRange, sourcePages.length);
  }, [mode, customRange, sourcePages.length]);

  const selectedSourcePages = useMemo<SourcePageRef[]>(() => {
    if (mode !== 'custom_pages') return sourcePages;
    if (!parsedCustomPages || parsedCustomPages.error) return [];
    const wanted = new Set(parsedCustomPages.pages);
    return sourcePages.filter((p) => wanted.has(p.globalPageNumber));
  }, [mode, parsedCustomPages, sourcePages]);

  const priceResult = useMemo(() => {
    return calculatePrintPrice({
      mode,
      totalSourcePages: sourcePages.length,
      customPagesCount:
        mode === 'custom_pages' ? parsedCustomPages?.pages.length ?? 0 : undefined,
      customDuplex,
      copies,
    });
  }, [mode, sourcePages.length, parsedCustomPages, customDuplex, copies]);

  const pollMachines = useCallback(async () => {
    try {
      const data = await fetchMachinesStatus(selectedMachineId);
      setMachines(data.machines);
      setAssignment(data.assignment);
      setServiceUnavailable(false);

      // Auto-select first available printer if current selection is null or offline
      setSelectedMachineId((current) => {
        const currentMachine = data.machines.find((m) => m.id === current);
        if (currentMachine && currentMachine.status !== 'Offline') {
          return current;
        }
        const firstAvailable = data.machines.find((m) => m.status === 'Available');
        if (firstAvailable) return firstAvailable.id;
        const firstOnline = data.machines.find((m) => m.status !== 'Offline');
        return firstOnline ? firstOnline.id : null;
      });
    } catch {
      setServiceUnavailable(true);
    }
  }, [selectedMachineId]);

  // Poll machine status on initial load and every 2 seconds
  useEffect(() => {
    void pollMachines();
    const timer = window.setInterval(() => {
      void pollMachines();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [pollMachines]);

  // Poll active and in-progress submitted jobs until terminal state (Completed / Failed)
  useEffect(() => {
    const activeIds = new Set<string>();
    if (activeJob && (activeJob.status === 'Waiting' || activeJob.status === 'Printing')) {
      activeIds.add(activeJob.id);
    }
    for (const j of submittedJobs) {
      if (j.status === 'Waiting' || j.status === 'Printing') {
        activeIds.add(j.id);
      }
    }

    if (activeIds.size === 0) return;

    const interval = window.setInterval(async () => {
      for (const id of activeIds) {
        try {
          const data = await fetchJobStatus(id);
          setMachines(data.machines);
          setActiveJob((prev) => (prev && prev.id === id ? data.job : prev));
          setSubmittedJobs((prev) =>
            prev.map((item) => (item.id === id ? data.job : item))
          );
        } catch {
          // Retry on next tick
        }
      }
    }, 1000);

    return () => window.clearInterval(interval);
  }, [activeJob, submittedJobs]);

  async function handleConfirmPrint() {
    if (isSubmitting || uploadedFiles.length === 0) return;

    setIsSubmitting(true);
    setSubmitError(null);

    try {
      const result = await submitPrintJob({
        idempotencyKey,
        files: uploadedFiles.map((f) => f.file),
        mode,
        customRange: mode === 'custom_pages' ? customRange : undefined,
        customDuplex: mode === 'custom_pages' ? customDuplex : undefined,
        copies,
        microPrintPdfBlob: mode === 'micro_print' ? microPrintPackage?.pdfBlob ?? null : null,
        preferredMachineId: selectedMachineId,
      });

      setMachines(result.machines);
      setActiveJob(result.job);
      setSubmittedJobs((prev) => {
        const exists = prev.some((j) => j.id === result.job.id);
        return exists ? prev : [result.job, ...prev];
      });
      setStep('status');
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Unable to submit print job.'
      );
      void pollMachines();
    } finally {
      setIsSubmitting(false);
    }
  }

  function handleStartNewPrint() {
    setUploadedFiles([]);
    setMode('single_side');
    setCustomRange('');
    setCustomDuplex(false);
    setCopies(1);
    setMicroPrintPackage(null);
    setSubmitError(null);
    setActiveJob(null);
    setStep('upload');
  }

  const selectedPrinterName =
    machines.find((m) => m.id === selectedMachineId)?.name ?? null;

  return (
    <div className="min-h-screen bg-gradient-to-b from-blue-50/80 via-slate-50 to-indigo-50/60 text-slate-900">
      <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
        {/* Top Brand Header: PRINT KARO tool at PURAVI GRAPHICS shop */}
        <header className="rounded-2xl border border-blue-200/80 bg-white px-6 py-5 shadow-xs">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-3.5">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-xs">
                <Printer className="h-6 w-6" aria-hidden="true" />
              </div>
              <div>
                <h1 className="text-2xl font-extrabold tracking-tight text-slate-900 sm:text-3xl">
                  PRINT KARO
                </h1>
                <p className="text-sm font-medium text-blue-700">
                  PURAVI GRAPHICS · Student Xerox &amp; Printing
                </p>
              </div>
            </div>

            {selectedPrinterName && step !== 'setup' && step !== 'status' && (
              <button
                type="button"
                onClick={() => setStep('setup')}
                className="inline-flex items-center gap-2 self-start rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2 text-xs font-semibold text-blue-800 hover:bg-blue-100 transition-colors sm:self-auto whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Printer: {selectedPrinterName} (Change)</span>
              </button>
            )}
          </div>
        </header>

        {/* Main Single-Page Workflow */}
        <main className="mt-6">
          {step === 'setup' && (
            <PrinterSetup
              machines={machines}
              selectedMachineId={selectedMachineId}
              onSelectMachine={setSelectedMachineId}
              onRefreshPrinters={pollMachines}
              serviceUnavailable={serviceUnavailable}
              onContinue={() => setStep('upload')}
            />
          )}

          {step === 'upload' && (
            <Upload
              files={uploadedFiles}
              onFilesChange={(nextFiles) => {
                setUploadedFiles(nextFiles);
                setCustomRange('');
              }}
              onBack={() => setStep('setup')}
              onNext={() => setStep('options')}
            />
          )}

          {step === 'options' && (
            <PrintOptions
              sourcePages={sourcePages}
              mode={mode}
              onModeChange={setMode}
              customRange={customRange}
              onCustomRangeChange={setCustomRange}
              customDuplex={customDuplex}
              onCustomDuplexChange={setCustomDuplex}
              copies={copies}
              onCopiesChange={setCopies}
              priceResult={priceResult}
              microPrintPackage={microPrintPackage}
              microPrintLoading={microPrintLoading}
              microPrintError={microPrintError}
              onBack={() => setStep('upload')}
              onNext={() => setStep('preview')}
            />
          )}

          {step === 'preview' && (
            <Preview
              mode={mode}
              customDuplex={customDuplex}
              selectedPages={selectedSourcePages}
              microPrintPackage={microPrintPackage}
              priceResult={priceResult}
              assignment={assignment}
              selectedPrinterName={selectedPrinterName}
              isSubmitting={isSubmitting}
              submitError={submitError}
              onBack={() => setStep('options')}
              onConfirmPrint={() => void handleConfirmPrint()}
            />
          )}

          {step === 'status' && activeJob && (
            <section aria-labelledby="job-status-heading" className="space-y-6">
              <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs space-y-5">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 pb-4">
                  <div>
                    <p className="font-mono text-xs font-semibold text-slate-500 tabular-nums">
                      Job ID: {activeJob.id}
                    </p>
                    <h2
                      id="job-status-heading"
                      className="mt-1 text-xl font-bold text-slate-900"
                    >
                      {activeJob.fileSummary}
                    </h2>
                  </div>

                  <div
                    className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-1.5 text-sm font-bold ${getJobStatusTone(
                      activeJob.status
                    )}`}
                  >
                    {activeJob.status === 'Waiting' && (
                      <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    {activeJob.status === 'Printing' && (
                      <Printer className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    {activeJob.status === 'Completed' && (
                      <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    {activeJob.status === 'Failed' && (
                      <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span>{activeJob.status}</span>
                  </div>
                </div>

                <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm font-semibold text-blue-950">
                  {activeJob.notificationMessage}
                </div>

                <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                    <dt className="text-xs font-medium text-slate-500">Selected Machine</dt>
                    <dd className="mt-1 text-sm font-bold text-slate-900">
                      {activeJob.assignedMachineName ?? 'Pending Next Available Machine'}
                    </dd>
                  </div>

                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                    <dt className="text-xs font-medium text-slate-500">Queue Position</dt>
                    <dd className="mt-1 font-mono text-sm font-bold text-slate-900 tabular-nums">
                      {activeJob.status === 'Waiting'
                        ? `#${activeJob.queuePosition} in queue`
                        : activeJob.status === 'Printing'
                          ? 'Active on machine'
                          : 'Finished'}
                    </dd>
                  </div>

                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                    <dt className="text-xs font-medium text-slate-500">Sheet Progress</dt>
                    <dd className="mt-1 font-mono text-sm font-bold text-slate-900 tabular-nums">
                      {activeJob.printedSheets} / {activeJob.totalPhysicalSheets} sheets
                    </dd>
                  </div>

                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                    <dt className="text-xs font-medium text-slate-500">Total Price</dt>
                    <dd className="mt-1 font-mono text-sm font-bold text-blue-600 tabular-nums">
                      {formatCurrency(activeJob.totalPrice)}
                    </dd>
                  </div>
                </dl>

                {activeJob.errorMessage && (
                  <p role="alert" className="text-sm font-semibold text-red-700">
                    {activeJob.errorMessage}
                  </p>
                )}

                <div className="flex items-center justify-end border-t border-slate-200 pt-4">
                  <button
                    type="button"
                    onClick={handleStartNewPrint}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:from-blue-700 hover:to-indigo-700 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Print Another File
                  </button>
                </div>
              </div>

              {submittedJobs.length > 1 && (
                <div className="rounded-2xl border border-slate-200 bg-white shadow-xs">
                  <div className="border-b border-slate-200 px-5 py-3.5 text-sm font-bold text-slate-900">
                    Your Submitted Print Jobs
                  </div>
                  <ul className="divide-y divide-slate-200">
                    {submittedJobs.map((job) => (
                      <li
                        key={job.id}
                        className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 text-sm"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-slate-900">
                            {job.fileSummary}
                          </p>
                          <p className="text-xs text-slate-500 tabular-nums">
                            <span className="font-mono">{job.id}</span> ·{' '}
                            {job.assignedMachineName ?? 'Shared Waiting Queue'} ·{' '}
                            {job.printedSheets}/{job.totalPhysicalSheets} sheets
                            {job.status === 'Waiting' && job.queuePosition > 0
                              ? ` · Queue #${job.queuePosition}`
                              : ''}
                          </p>
                        </div>

                        <div className="flex items-center gap-4 shrink-0">
                          <span className="font-mono text-sm font-semibold text-slate-900 tabular-nums">
                            {formatCurrency(job.totalPrice)}
                          </span>
                          <span
                            className={`rounded-lg border px-2.5 py-1 text-xs font-semibold ${getJobStatusTone(
                              job.status
                            )}`}
                          >
                            {job.status}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
