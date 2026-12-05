import { DARK, LIGHT, TEXT_PAIRS, contrast, hexToHslTriple, themeCss } from "@web-console-next/styles/theme";

// CR-2: the redesign's colour tokens (design §1 of agentdesk-console-redesign).

describe("theme tokens", () => {
  for (const [name, palette] of [["light", LIGHT], ["dark", DARK]] as const) {
    it.each(TEXT_PAIRS)(`${name}: %s on %s reads at WCAG AA`, (text, ground) => {
      expect(contrast(palette[text], palette[ground])).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("keeps the prototype's measured ratios", () => {
    expect(contrast(LIGHT.foreground, LIGHT.background)).toBeCloseTo(11.6, 1);
    expect(contrast(DARK["primary-foreground"], DARK.primary)).toBeCloseTo(8.1, 1);
  });

  it("emits HSL triples the Tailwind config can read", () => {
    expect(hexToHslTriple("#0051c3")).toBe("215.1 100% 38.2%");
    expect(hexToHslTriple("#ffffff")).toBe("0 0% 100%");
    const css = themeCss();
    expect(css).toContain(":root{--background:0 0% 94.9%;");
    expect(css).toContain(".dark{--background:0 0% 11.4%;");
    expect(css).not.toMatch(/#[0-9a-f]{6}/i);
  });
});
