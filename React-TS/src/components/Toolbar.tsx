import { Upload, FileText, Zap, Download } from 'lucide-react';
import { AppLogo } from '@/components/icons/AppLogo';
import { useNetworkStore } from '@/store';
import { useUIStore } from '@/store';
import { useSimulationStore } from '@/store';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { downloadSimulationResults } from '@/lib/download-results';
import { resetSession } from '@/lib/reset-session';

function formatStep(s: number): string {
  return s < 1 ? `${+(s * 1000).toPrecision(3)} ms` : `${+s.toPrecision(3)} s`;
}

export function Toolbar() {
  const fileName = useNetworkStore((s) => s.fileName);
  const network = useNetworkStore((s) => s.network);
  const setSidebarMode = useUIStore((s) => s.setSidebarMode);
  const setSidebarOpen = useUIStore((s) => s.setSidebarOpen);
  const status = useSimulationStore((s) => s.status);
  const progress = useSimulationStore((s) => s.progress);
  const progressStage = useSimulationStore((s) => s.progressStage);
  const error = useSimulationStore((s) => s.error);
  const results = useSimulationStore((s) => s.results);
  const settings = useSimulationStore((s) => s.settings);
  const events = useSimulationStore((s) => s.events);

  const handleDownloadResults = () => {
    if (!results) return;
    downloadSimulationResults(results, {
      fileName: fileName ?? undefined,
      network,
      settings,
      events,
    });
  };

  const handleNewFile = () => {
    resetSession();
  };

  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-2 sm:px-4 bg-background/80 backdrop-blur-sm">
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
        <div className="flex shrink-0 items-center gap-2.5">
          <AppLogo className="size-7" />
          <span className="hidden sm:inline font-semibold text-sm tracking-tight">TSNet-TS</span>
        </div>
        {fileName && (
          <>
            <Separator orientation="vertical" className="hidden md:block h-4" />
            <div className="hidden md:flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <FileText className="size-3.5 shrink-0" />
              <span className="truncate text-xs font-medium">{fileName}</span>
            </div>
            <Button
              variant="default"
              size="sm"
              className="shrink-0 gap-1.5 md:ml-1"
              onClick={() => { setSidebarMode('transient'); setSidebarOpen(true); }}
            >
              <Zap className="size-3.5" />
              <span className="sm:hidden">Run</span>
              <span className="hidden sm:inline">Run Transient</span>
            </Button>
          </>
        )}
        {status === 'success' && results && (
          <>
            <Badge
              variant="secondary"
              className="hidden lg:inline-flex bg-emerald-50 text-emerald-700 border-emerald-200"
              title={results.outputStep
                ? `Results saved every ${formatStep(results.outputStep)} of simulated time, so this network fits in memory.`
                : undefined}
            >
              Simulation Complete
            </Badge>
            {results.notice && (
              <Badge
                variant="secondary"
                className="bg-amber-50 text-amber-800 border-amber-200 cursor-help"
                title={results.notice}
                aria-label={results.notice}
              >
                Check low pressures
              </Badge>
            )}
            <Button
              variant="outline"
              size="sm"
              className="shrink-0 gap-1.5"
              onClick={handleDownloadResults}
              title="Download JSON"
              aria-label="Download JSON"
            >
              <Download className="size-3.5" />
              <span className="hidden sm:inline">Download JSON</span>
            </Button>
          </>
        )}
        {status === 'running' && (
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:flex-none">
            <div className="flex flex-1 items-center gap-2 sm:min-w-[200px]">
              <div className="h-1.5 flex-1 rounded-full bg-blue-100 overflow-hidden">
                <div
                  className="h-full rounded-full bg-blue-600 transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <span className="text-xs font-medium text-blue-700 tabular-nums whitespace-nowrap">
                {Math.round(progress)}%
              </span>
            </div>
            <span className="hidden md:inline text-xs text-muted-foreground whitespace-nowrap">
              {progressStage || 'Starting...'}
            </span>
          </div>
        )}
        {status === 'error' && error && (
          <Badge variant="secondary" className="min-w-0 bg-red-50 text-red-700 border-red-200 max-w-xs truncate" title={error}>
            <span className="sm:hidden">Failed — see console</span>
            <span className="hidden sm:inline">Simulation failed — see console</span>
          </Badge>
        )}
      </div>
      {network && (
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={handleNewFile}
          title="New File"
          aria-label="New File"
        >
          <Upload className="size-3.5" />
          <span className="hidden sm:inline">New File</span>
        </Button>
      )}
    </header>
  );
}
