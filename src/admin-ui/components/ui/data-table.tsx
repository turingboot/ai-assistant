import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { tableFeatures, type ColumnDef, type RowData, useTable } from "@tanstack/react-table";
import { cn } from "../../lib/utils";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./table";

export interface DataTableColumnMeta {
  className?: string;
  headerClassName?: string;
  sortKey?: string;
}

const dataTableFeatures = tableFeatures({
  columnMeta: {} as DataTableColumnMeta,
});

export type DataTableColumnDef<TData extends RowData> = ColumnDef<typeof dataTableFeatures, TData>;
export type DataTableSortDirection = "asc" | "desc";

interface DataTableProps<TData extends RowData> {
  columns: ReadonlyArray<DataTableColumnDef<TData>>;
  data: TData[];
  emptyMessage: string;
  sort?: string;
  order?: DataTableSortDirection;
  onSortChange?: (sort: string, order: DataTableSortDirection) => void;
  getRowId?: (row: TData, index: number) => string;
  className?: string;
}

export function DataTable<TData extends RowData>({
  columns,
  data,
  emptyMessage,
  sort,
  order = "asc",
  onSortChange,
  getRowId,
  className,
}: DataTableProps<TData>): React.JSX.Element {
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data,
    getRowId,
  });
  const columnCount = table.getAllLeafColumns().length;

  return (
    <Table className={cn("data-table", className)}>
      <TableHeader>
        {table.getHeaderGroups().map((headerGroup) => (
          <TableRow key={headerGroup.id}>
            {headerGroup.headers.map((header) => {
              const meta = header.column.columnDef.meta;
              const sortKey = meta?.sortKey;
              const active = Boolean(sortKey && sortKey === sort);
              const ariaSort = active ? (order === "asc" ? "ascending" : "descending") : undefined;

              return (
                <TableHead
                  key={header.id}
                  colSpan={header.colSpan}
                  className={cn(meta?.className, meta?.headerClassName)}
                  aria-sort={ariaSort}
                >
                  {header.isPlaceholder ? null : sortKey && onSortChange ? (
                    <button
                      type="button"
                      className={cn("data-table-sort", active && "is-active")}
                      onClick={() => onSortChange(sortKey, active && order === "asc" ? "desc" : "asc")}
                    >
                      <table.FlexRender header={header} />
                      {active ? (order === "asc" ? <ArrowUp /> : <ArrowDown />) : <ChevronsUpDown />}
                    </button>
                  ) : (
                    <table.FlexRender header={header} />
                  )}
                </TableHead>
              );
            })}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {table.getRowModel().rows.length > 0 ? table.getRowModel().rows.map((row) => (
          <TableRow key={row.id} data-state="idle">
            {row.getAllCells().map((cell) => (
              <TableCell key={cell.id} className={cell.column.columnDef.meta?.className}>
                <table.FlexRender cell={cell} />
              </TableCell>
            ))}
          </TableRow>
        )) : (
          <TableRow className="data-table-empty-row">
            <TableCell colSpan={columnCount} className="data-table-empty">
              {emptyMessage}
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}
