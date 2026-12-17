import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown";

describe("renderMarkdown ohne DOM", () => {
  it("wirft, statt ungeprüftes HTML zu liefern", () => {
    expect(() => renderMarkdown("<img src=x onerror=alert(1)>", "a.md")).toThrow(/DOM/);
  });
});
