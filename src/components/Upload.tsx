import React, { useRef, useState } from 'react';
import { FileText, Image as ImageIcon, Trash2, UploadCloud } from 'lucide-react';
import {
  inspectUploadedFile,
  type UploadedDocumentFile,
} from '../utils/documentProcessor.ts';

interface UploadProps {
  files: UploadedDocumentFile[];
  onFilesChange: (files: UploadedDocumentFile[]) => void;
  onBack: () => void;
  onNext: () => void;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const Upload: React.FC<UploadProps> = ({
  files,
  onFilesChange,
  onBack,
  onNext,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isReading, setIsReading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const totalPages = files.reduce((sum, item) => sum + item.pageCount, 0);

  async function processIncomingFiles(fileList: FileList | File[]) {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    setErrorMessage(null);
    setIsReading(true);

    try {
      const inspected: UploadedDocumentFile[] = [];
      for (const rawFile of incoming) {
        const result = await inspectUploadedFile(rawFile);
        inspected.push(result);
      }
      onFilesChange([...files, ...inspected]);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Could not read one of the selected files.'
      );
    } finally {
      setIsReading(false);
      if (inputRef.current) {
        inputRef.current.value = '';
      }
    }
  }

  function handleDrop(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    setIsDragging(false);
    if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      void processIncomingFiles(event.dataTransfer.files);
    }
  }

  function handleDragOver(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (!isDragging) setIsDragging(true);
  }

  function handleDragLeave(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    setIsDragging(false);
  }

  function handleRemoveFile(id: string) {
    onFilesChange(files.filter((item) => item.id !== id));
    setErrorMessage(null);
  }

  function handleClearAll() {
    onFilesChange([]);
    setErrorMessage(null);
  }

  return (
    <section aria-labelledby="upload-heading" className="space-y-6">
      <div
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        className={`rounded-2xl border-2 border-dashed transition-colors duration-150 p-8 sm:p-12 text-center shadow-xs ${
          isDragging
            ? 'border-blue-600 bg-blue-100/70'
            : 'border-blue-300 bg-gradient-to-b from-white to-blue-50/70 hover:border-blue-500'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept="application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png"
          multiple
          onChange={(e) => {
            if (e.target.files) {
              void processIncomingFiles(e.target.files);
            }
          }}
          className="sr-only"
          id="file-upload-input"
        />

        <div className="mx-auto flex max-w-md flex-col items-center">
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white shadow-sm">
            <UploadCloud className="h-8 w-8" aria-hidden="true" />
          </div>

          <h2
            id="upload-heading"
            className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl"
          >
            Upload Your PDF or Images
          </h2>

          <p className="mt-2 text-sm text-slate-600">
            Drag and drop files here, or tap the button below to select PDF, JPG, JPEG, or PNG files from iOS or Android.
          </p>

          <button
            type="button"
            disabled={isReading}
            onClick={() => inputRef.current?.click()}
            className="mt-6 inline-flex min-h-[48px] items-center justify-center rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 px-8 py-3 text-base font-semibold text-white shadow-xs transition-colors duration-150 hover:from-blue-700 hover:to-indigo-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isReading ? 'Reading Files...' : 'Select Files to Print'}
          </button>

          <p className="mt-3 text-xs font-medium text-blue-700">
            Supports multiple PDFs and multiple photos in one job
          </p>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-700"
        >
          {errorMessage}
        </div>
      )}

      {files.length > 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 bg-slate-50/70 px-5 py-4 rounded-t-2xl">
            <div className="text-sm font-semibold text-slate-900">
              Uploaded Files{' '}
              <span className="font-normal text-slate-600 tabular-nums">
                ({files.length} {files.length === 1 ? 'file' : 'files'} · {totalPages}{' '}
                {totalPages === 1 ? 'page' : 'pages'} total)
              </span>
            </div>
            <button
              type="button"
              onClick={handleClearAll}
              className="text-sm font-semibold text-rose-600 hover:text-rose-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Remove All
            </button>
          </div>

          <ul className="divide-y divide-slate-200">
            {files.map((item) => (
              <li
                key={item.id}
                className="flex items-center justify-between gap-4 px-5 py-3.5"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                      item.kind === 'pdf'
                        ? 'bg-blue-50 text-blue-600'
                        : 'bg-emerald-50 text-emerald-600'
                    }`}
                  >
                    {item.kind === 'pdf' ? (
                      <FileText className="h-5 w-5" aria-hidden="true" />
                    ) : (
                      <ImageIcon className="h-5 w-5" aria-hidden="true" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-slate-900">
                      {item.name}
                    </p>
                    <p className="text-xs text-slate-500 tabular-nums">
                      {item.kind === 'pdf' ? 'PDF Document' : 'Image'} · {item.pageCount}{' '}
                      {item.pageCount === 1 ? 'page' : 'pages'} · {formatFileSize(item.sizeBytes)}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleRemoveFile(item.id)}
                  aria-label={`Remove ${item.name}`}
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-rose-50 hover:text-rose-600 transition-colors cursor-pointer"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>

          <div className="flex items-center justify-between gap-4 border-t border-slate-200 px-5 py-4">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-slate-300 bg-white px-6 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Back
            </button>
            <button
              type="button"
              disabled={isReading || totalPages === 0}
              onClick={onNext}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:from-blue-700 hover:to-indigo-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Next
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-start">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-slate-300 bg-white px-6 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Back to Printer Setup
          </button>
        </div>
      )}
    </section>
  );
};
