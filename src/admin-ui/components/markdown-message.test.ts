import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownMessage } from "./markdown-message";

function render(text: string): string {
  return renderToStaticMarkup(createElement(MarkdownMessage, { text }));
}

describe("MarkdownMessage", () => {
  it("renders common and GitHub-flavored Markdown structure", () => {
    const html = render([
      "**重点**",
      "",
      "1. 第一项",
      "2. 第二项",
      "",
      "| SKU | 数量 |",
      "| --- | ---: |",
      "| A-1 | 5 |",
    ].join("\n"));

    expect(html).toContain("<strong>重点</strong>");
    expect(html).toContain("<ol>");
    expect(html).toContain("<li>第一项</li>");
    expect(html).toContain("<table>");
    expect(html).toContain("<th>SKU</th>");
  });

  it("keeps raw HTML inert and opens Markdown links safely", () => {
    const html = render("<script>alert('xss')</script>\n\n[官网](https://example.com)");

    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noreferrer"');
  });
});
