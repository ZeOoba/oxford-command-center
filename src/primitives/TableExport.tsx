import { useRef, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { downloadTable } from '@/lib/table-export';
import { Button } from './Button';

/**
 * "Excel" button for the table in the element right after it. DataTable renders its own; put this
 * directly above the wrapper of a hand-written table. `children` sit before the button.
 */
export function TableExport({ onExport, children }: { onExport?: () => void; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const exportNext = () => {
    const next = ref.current?.nextElementSibling;
    const table = next instanceof HTMLTableElement ? next : next?.querySelector('table');
    if (table) downloadTable(table);
  };
  return (
    <div ref={ref} className="flex flex-wrap items-center justify-end gap-x-2 px-2 py-1 print:hidden">
      {children}
      <Button size="sm" variant="ghost" onPress={onExport ?? exportNext} aria-label="Export table to Excel">
        <Download size={12} /> Excel
      </Button>
    </div>
  );
}
