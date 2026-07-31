import { describe, expect, it } from "vitest";
import { layout } from "../../src/admin/views.js";

describe("admin layout navigation", () => {
  it("renders every navigation group expanded by default", () => {
    const html = layout("Products", "/admin/products/knowledge", "");

    expect(html).toContain('<details open><summary><svg class="nav-icon"');
    expect(html).toContain('<span>产品与价格</span></summary>');
    expect(html).toContain('href="/admin/faqs"');
    expect(html).toContain('href="/admin/import"');
    expect(html).toContain('知识库');
    expect(html).not.toContain('href="/admin/products/excel-import"');
  });
});
