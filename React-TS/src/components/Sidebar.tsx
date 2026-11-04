import { useNetworkStore } from '@/store';
import { useUIStore } from '@/store';
import { ScrollArea } from '@/components/ui/scroll-area';
import { NetworkPanel } from './panels/NetworkPanel';
import { TransientPanel } from './TransientPanel';

export function Sidebar() {
  const network = useNetworkStore((s) => s.network);
  const sidebarMode = useUIStore((s) => s.sidebarMode);

  if (!network) return null;

  return (
    <div className="absolute inset-y-0 left-0 z-[1100] w-[var(--sidebar-w)] shadow-2xl md:static md:z-auto md:shadow-none shrink-0 h-full flex flex-col border-r bg-background">
      {sidebarMode === 'transient' ? (
        <TransientPanel />
      ) : (
        <ScrollArea className="flex-1">
          <NetworkPanel />
        </ScrollArea>
      )}
    </div>
  );
}
