import React, { useMemo, useState } from 'react';
import { Bluetooth, CheckCircle2, Printer, RefreshCw, Wifi } from 'lucide-react';
import type { MachineId, MachineInfo } from '../services/printService.ts';

interface PrinterSetupProps {
  machines: MachineInfo[];
  selectedMachineId: MachineId | null;
  onSelectMachine: (id: MachineId) => void;
  onRefreshPrinters: () => Promise<void>;
  serviceUnavailable: boolean;
  onContinue: () => void;
}

type DevicePlatform = 'ios' | 'android' | 'desktop';

function detectDevicePlatform(): DevicePlatform {
  if (typeof navigator === 'undefined') return 'desktop';
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) return 'android';
  const isAppleTouch =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isAppleTouch) return 'ios';
  return 'desktop';
}

interface NavigatorWithBluetooth extends Navigator {
  bluetooth?: {
    requestDevice: (options: { acceptAllDevices?: boolean }) => Promise<{ name?: string }>;
  };
}

export const PrinterSetup: React.FC<PrinterSetupProps> = ({
  machines,
  selectedMachineId,
  onSelectMachine,
  onRefreshPrinters,
  serviceUnavailable,
  onContinue,
}) => {
  const platform = useMemo(() => detectDevicePlatform(), []);
  const [isScanning, setIsScanning] = useState(false);
  const [wifiReady, setWifiReady] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [btStatus, setBtStatus] = useState<'prompt' | 'granted' | 'ios_wifi' | 'denied'>('prompt');
  const [btDeviceName, setBtDeviceName] = useState<string | null>(null);
  const [scanMessage, setScanMessage] = useState<string | null>(null);

  const anyOnline = machines.some((m) => m.status !== 'Offline');
  const selectedMachine = machines.find((m) => m.id === selectedMachineId) ?? null;
  const canProceed = !serviceUnavailable && anyOnline && selectedMachine !== null;

  async function handleEnableWifiAndBluetooth() {
    setIsScanning(true);
    setScanMessage(null);
    setWifiReady(typeof navigator !== 'undefined' ? navigator.onLine : true);

    try {
      await onRefreshPrinters();

      const nav = navigator as NavigatorWithBluetooth;
      if (platform !== 'ios' && nav.bluetooth && typeof nav.bluetooth.requestDevice === 'function') {
        try {
          const device = await nav.bluetooth.requestDevice({ acceptAllDevices: true });
          setBtStatus('granted');
          setBtDeviceName(device?.name || 'Bluetooth Printer Paired');
          setScanMessage('Wi-Fi and Bluetooth checked. Available shop printers are ready below.');
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (msg.toLowerCase().includes('cancel')) {
            setBtStatus('prompt');
            setScanMessage('Shop Wi-Fi printers refreshed. Select an available printer below.');
          } else {
            setBtStatus('denied');
            setScanMessage(
              'Please turn on Bluetooth & Wi-Fi in your device settings, or print via shop Wi-Fi below.'
            );
          }
        }
      } else {
        setBtStatus('ios_wifi');
        setScanMessage(
          platform === 'ios'
            ? 'Connected via iOS Wi-Fi. Make sure Wi-Fi & Bluetooth are on in Control Center, then select your printer below.'
            : 'Wi-Fi printer scan complete. Select an available printer below.'
        );
      }
    } finally {
      setIsScanning(false);
    }
  }

  return (
    <section aria-labelledby="setup-heading" className="space-y-6">
      {/* Wi-Fi & Bluetooth Permission Notification */}
      <div className="rounded-2xl border border-blue-200 bg-gradient-to-br from-blue-600 via-indigo-600 to-blue-700 p-6 text-white shadow-sm">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-2">
            <div className="flex items-center gap-2.5 text-sm font-semibold text-blue-100">
              <Wifi className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Wi-Fi &amp; Bluetooth Setup</span>
              <span aria-hidden="true">·</span>
              <Bluetooth className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>iOS &amp; Android Ready</span>
            </div>

            <h2
              id="setup-heading"
              className="text-xl font-bold tracking-tight text-white sm:text-2xl"
            >
              Turn on Wi-Fi &amp; Bluetooth and Choose a Printer
            </h2>

            <p className="max-w-2xl text-sm text-blue-50">
              {platform === 'ios'
                ? 'Enable Wi-Fi and Bluetooth in your iPhone or iPad Control Center, then tap Scan Printers to select an available PURAVI GRAPHICS printer.'
                : platform === 'android'
                  ? 'Turn on Wi-Fi and Bluetooth in Android Quick Settings, allow Bluetooth permission when prompted, and select an available printer below.'
                  : 'Ensure Wi-Fi and Bluetooth are turned on, allow permission if prompted, and choose an available shop printer to begin.'}
            </p>
          </div>

          <button
            type="button"
            disabled={isScanning}
            onClick={() => void handleEnableWifiAndBluetooth()}
            className="inline-flex min-h-[48px] shrink-0 items-center justify-center gap-2 rounded-xl bg-white px-5 py-3 text-sm font-bold text-blue-700 shadow-xs transition-colors hover:bg-blue-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-60 whitespace-nowrap cursor-pointer"
          >
            <RefreshCw
              className={`h-4 w-4 shrink-0 ${isScanning ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{isScanning ? 'Checking...' : 'Turn On / Scan Printers'}</span>
          </button>
        </div>

        {/* Connectivity Status Row */}
        <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-white/20 pt-3.5 text-xs font-medium text-blue-100">
          <span className="inline-flex items-center gap-1.5">
            <Wifi className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Wi-Fi / Network: {wifiReady && !serviceUnavailable ? 'Connected' : 'Check Connection'}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Bluetooth className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Bluetooth:{' '}
            {btStatus === 'granted'
              ? btDeviceName || 'Allowed'
              : btStatus === 'ios_wifi'
                ? 'Ready via iOS Wi-Fi'
                : btStatus === 'denied'
                  ? 'Check Device Settings'
                  : 'Tap Scan to Check'}
          </span>
        </div>
      </div>

      {scanMessage && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-900">
          {scanMessage}
        </div>
      )}

      {serviceUnavailable && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800"
        >
          Unable to reach the shop print service. Make sure your device is connected to the shop Wi-Fi.
        </div>
      )}

      {/* Selectable Available Printers */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-base font-semibold text-slate-900">
            Select an Available Printer
          </h3>
          <span className="text-xs font-medium text-slate-500">
            If your chosen printer becomes busy, your job queues or routes automatically
          </span>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {machines.map((machine, idx) => {
            const isSelected = selectedMachineId === machine.id;
            const isOffline = machine.status === 'Offline';
            const isAvailable = machine.status === 'Available';
            const cardAccent =
              idx === 0
                ? 'from-blue-50 to-indigo-50/70'
                : 'from-teal-50 to-emerald-50/70';

            return (
              <button
                key={machine.id}
                type="button"
                disabled={isOffline}
                onClick={() => onSelectMachine(machine.id)}
                aria-pressed={isSelected}
                className={`flex flex-col justify-between gap-4 rounded-2xl border-2 p-5 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                  isOffline
                    ? 'cursor-not-allowed border-slate-200 bg-slate-50 opacity-60'
                    : isSelected
                      ? `cursor-pointer border-blue-600 bg-gradient-to-br ${cardAccent}`
                      : 'cursor-pointer border-slate-200 bg-white hover:border-blue-300'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div
                      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
                        isSelected
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      <Printer className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div>
                      <p className="text-base font-bold text-slate-900">
                        {machine.name}
                      </p>
                      <p className="text-xs text-slate-600">
                        PURAVI GRAPHICS · Wi-Fi / Bluetooth Spooler
                      </p>
                    </div>
                  </div>

                  {isSelected && (
                    <CheckCircle2
                      className="h-5 w-5 shrink-0 text-blue-600"
                      aria-hidden="true"
                    />
                  )}
                </div>

                <div className="flex items-center justify-between border-t border-slate-200/80 pt-3 text-xs font-semibold">
                  <span
                    className={
                      isAvailable
                        ? 'text-emerald-700'
                        : machine.status === 'Busy'
                          ? 'text-amber-700'
                          : 'text-red-700'
                    }
                  >
                    Status: {machine.status}
                  </span>
                  <span className="text-slate-600">
                    {isSelected
                      ? 'Selected Printer'
                      : isOffline
                        ? 'Unavailable'
                        : 'Tap to Select'}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex items-center justify-end pt-2">
        <button
          type="button"
          disabled={!canProceed}
          onClick={onContinue}
          className="inline-flex min-h-[48px] w-full items-center justify-center rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 px-8 py-3 text-base font-semibold text-white shadow-xs transition-colors hover:from-blue-700 hover:to-indigo-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto whitespace-nowrap shrink-0 cursor-pointer"
        >
          Continue to Upload
        </button>
      </div>
    </section>
  );
};
