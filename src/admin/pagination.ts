export const ADMIN_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
export const DEFAULT_ADMIN_PAGE_SIZE = 20;

export type AdminSortOrder = "asc" | "desc";

export interface AdminListQuery {
  page: number;
  pageSize: number;
  offset: number;
  query: string;
  status: string;
  sort: string;
  order: AdminSortOrder;
}

/**
 * Every admin list uses the same bounded query contract. Route handlers still
 * whitelist their own sort/status values before passing them to SQL.
 */
export function parseAdminListQuery(
  value: (key: string) => string | undefined,
  defaults: { sort?: string; order?: AdminSortOrder } = {},
): AdminListQuery {
  const requestedPage = Number(value("page") ?? "1");
  const requestedPageSize = Number(value("pageSize") ?? DEFAULT_ADMIN_PAGE_SIZE);
  const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const pageSize = ADMIN_PAGE_SIZE_OPTIONS.includes(requestedPageSize as (typeof ADMIN_PAGE_SIZE_OPTIONS)[number])
    ? requestedPageSize
    : DEFAULT_ADMIN_PAGE_SIZE;
  const order = value("order") === "asc" || value("order") === "desc"
    ? value("order") as AdminSortOrder
    : defaults.order ?? "desc";
  return {
    page,
    pageSize,
    offset: (page - 1) * pageSize,
    query: (value("q") ?? "").trim(),
    status: (value("status") ?? "").trim(),
    sort: (value("sort") ?? defaults.sort ?? "").trim(),
    order,
  };
}

export function pageMetadata(total: number, query: Pick<AdminListQuery, "page" | "pageSize">): {
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
} {
  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    pageCount: Math.max(1, Math.ceil(total / query.pageSize)),
  };
}
