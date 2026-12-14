import { describe, expect, it, vi } from "vitest";
import { formatCurrencyAmount, formatPercentageAmount } from "@/i18n/format";

describe("company report amount formatting", () => {
  it("reuses display rules across 50 rows without retaining previous amounts or mixing precision", () => {
    const constructors = vi.spyOn(Intl, "NumberFormat");
    try {
      for (let row = 0; row < 50; row++) {
        const amount = `${row}.01`;
        expect(formatCurrencyAmount("en", amount, "MAD")).toBe(`MAD\u00a0${amount}`);
        expect(formatCurrencyAmount("en", amount, "EUR")).toBe(`EUR\u00a0${amount}`);
        expect(formatPercentageAmount("en", amount, 2)).toBe(`+${amount}%`);
        expect(formatPercentageAmount("en", `${row}.1`)).toBe(`+${row}.1%`);
      }
      expect(constructors).toHaveBeenCalledTimes(4);
    } finally {
      constructors.mockRestore();
    }
  });

  it("keeps localized signs, currency codes and exact cents after eviction", () => {
    const exact = "-9007199254740991.99";
    const prior = formatCurrencyAmount("fr", exact, "MAD");
    expect(prior).toBe("-9\u202f007\u202f199\u202f254\u202f740\u202f991,99\u00a0MAD");
    const constructors = vi.spyOn(Intl, "NumberFormat");
    try {
      for (const locale of ["en", "ar", "fr"] as const) {
        for (const code of ["AED", "CAD", "CHF", "CNY", "EUR", "GBP", "JPY", "KWD", "MXN", "QAR", "SAR", "USD"]) {
          expect(formatCurrencyAmount(locale, "0.01", code)).toContain(code);
        }
      }
      constructors.mockClear();
      expect(formatCurrencyAmount("fr", exact, "MAD")).toBe(prior);
      expect(constructors).toHaveBeenCalledTimes(1);
      expect(formatCurrencyAmount("fr", "0.00", "MAD")).toBe("0,00\u00a0MAD");
      expect(formatPercentageAmount("fr", "0.00", 2)).toBe("0,00\u00a0%");
      expect(formatPercentageAmount("en", "-0.01", 2)).toBe("-0.01%");
    } finally {
      constructors.mockRestore();
    }
  });

  it("validates every value and rejects malformed currency codes after warmup", () => {
    expect(formatCurrencyAmount("en", "1.01", "EUR")).toContain("1.01");
    expect(() => formatCurrencyAmount("en", "NaN", "EUR")).toThrow("non-finite");
    expect(() => formatCurrencyAmount("en", "0.00", "EUR!")).toThrow(RangeError);
    expect(() => formatPercentageAmount("en", "8.1", 2)).toThrow("Exact percentage");
    expect(formatPercentageAmount("en", "8.10", 2)).toBe("+8.10%");
  });
});
