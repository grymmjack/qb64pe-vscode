import * as assert from "assert";
import {
  parseGlobalSlots,
  parseLocalSlots,
  resolveGlobals,
  resolveLocals,
  sourceName,
} from "../../core/vwatchVars";
import { parseContent } from "../../core/parser";

// The generated-C variable table is what makes live variable inspection
// possible; these tests pin the decoding of the compiler's C names.
describe("core/vwatchVars", () => {
  const globalC = [
    "void *vwatch_global_vars[ 4];",
    "vwatch_global_vars[0] = &__SINGLE_X;",
    "vwatch_global_vars[1] = &__STRING_CH;",
    "vwatch_global_vars[2] = &__ARRAY_SINGLE_BALL;",
    "vwatch_global_vars[3] = &___INTEGER64_BIG;",
  ].join("\n");

  const localC = [
    "void *vwatch_local_vars[ 2];",
    "vwatch_local_vars[0] = &_SUB_GREET_INTEGER_N;",
    "vwatch_local_vars[1] = &_SUB_GREET_STRING_MSG;",
    "vwatch_local_vars[0] = &_SUB_OTHER_LONG_K;",
  ].join("\n");

  it("extracts global slots with their index", () => {
    const slots = parseGlobalSlots(globalC);
    assert.strictEqual(slots.length, 4);
    assert.deepStrictEqual(slots[0], { index: 0, cname: "__SINGLE_X" });
    assert.deepStrictEqual(slots[2], { index: 2, cname: "__ARRAY_SINGLE_BALL" });
  });

  it("resolves global scalars to name/type/size", () => {
    const vars = resolveGlobals(globalC);
    const byName = new Map(vars.map((v) => [v.name, v]));
    assert.deepStrictEqual(byName.get("X"), {
      index: 0,
      name: "X",
      varType: "SINGLE",
      size: 4,
      isArray: false,
    });
    assert.deepStrictEqual(byName.get("CH"), {
      index: 1,
      name: "CH",
      varType: "STRING",
      size: 12,
      isArray: false,
    });
  });

  it("marks arrays and handles underscore-prefixed types", () => {
    const vars = resolveGlobals(globalC);
    const ball = vars.find((v) => v.name === "BALL")!;
    assert.strictEqual(ball.isArray, true);
    assert.strictEqual(ball.varType, "SINGLE");
    const big = vars.find((v) => v.name === "BIG")!;
    assert.strictEqual(big.varType, "_INTEGER64");
    assert.strictEqual(big.size, 8);
  });

  it("resolves only the requested routine's locals", () => {
    const greet = resolveLocals(localC, "SUB_GREET");
    assert.deepStrictEqual(
      greet.map((v) => v.name).sort(),
      ["MSG", "N"]
    );
    const n = greet.find((v) => v.name === "N")!;
    assert.strictEqual(n.index, 0);
    assert.strictEqual(n.varType, "INTEGER");

    const other = resolveLocals(localC, "SUB_OTHER");
    assert.deepStrictEqual(other.map((v) => v.name), ["K"]);
  });

  it("parses local slots regardless of routine", () => {
    assert.strictEqual(parseLocalSlots(localC).length, 3);
  });

  it("flags UDT variables (type resolved elsewhere)", () => {
    const vars = resolveGlobals("vwatch_global_vars[0] = &__UDT_P;");
    assert.strictEqual(vars.length, 1);
    assert.strictEqual(vars[0].name, "P");
    assert.strictEqual(vars[0].isUDT, true);
    assert.strictEqual(vars[0].isArray, false);
  });

  describe("sourceName", () => {
    const symbols = parseContent(
      [
        "DIM valueStep%, arr%(10)",
        "i% = 1",
        "i! = 2.5",
        "greet 1, 2",
        "SUB greet (firstArg%, plainArg AS LONG)",
        "  DIM valueSTEP%",
        "  diff% = firstArg% - plainArg",
        "END SUB",
      ].join("\n"),
      "/t.bas"
    );
    const v = (name: string, varType = "INTEGER") => ({ index: 0, name, varType, size: 2, isArray: false });

    it("restores the spelling and sigil of module-level names", () => {
      assert.strictEqual(sourceName(v("VALUESTEP"), "", symbols), "valueStep%");
      assert.strictEqual(sourceName(v("ARR"), "", symbols), "arr%");
    });

    it("looks up locals and parameters in their own routine", () => {
      assert.strictEqual(sourceName(v("VALUESTEP"), "SUB_GREET", symbols), "valueSTEP%");
      assert.strictEqual(sourceName(v("DIFF"), "SUB_GREET", symbols), "diff%");
      assert.strictEqual(sourceName(v("FIRSTARG"), "SUB_GREET", symbols), "firstArg%");
      assert.strictEqual(sourceName(v("PLAINARG", "LONG"), "SUB_GREET", symbols), "plainArg");
    });

    it("picks the name matching the variable's type", () => {
      assert.strictEqual(sourceName(v("I"), "", symbols), "i%");
      assert.strictEqual(sourceName(v("I", "SINGLE"), "", symbols), "i!");
    });

    it("falls back to the compiler's name", () => {
      assert.strictEqual(sourceName(v("NOPE"), "", symbols), "NOPE");
      assert.strictEqual(sourceName(v("DIFF"), "SUB_MISSING", symbols), "DIFF");
    });
  });
});
