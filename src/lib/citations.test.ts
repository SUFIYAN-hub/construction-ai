import { describe, it, expect } from "vitest"
import { clauseNumbers, citedSources, unverifiedClauses, displaySource } from "./citations"

const codes = [
  { source: "NBC 2016 Cl.12.2.2 - Habitable Rooms", content: "Rooms need 9.5 sq m. See also Cl.12.2.3." },
  { source: "NBC 2016 Cl.8.2.1.3 - Side Open Space", content: "3 m on both sides." },
  { source: "NBC 2016 - Setbacks", content: "General overview." },
]

describe("clauseNumbers", () => {
  it("finds the common ways of writing a clause", () => {
    expect(clauseNumbers("per Cl.12.2.2 and Clause 8.2.1.3, also Cl. 4.3 and cl 5.1.2")).toEqual(["12.2.2", "8.2.1.3", "4.3", "5.1.2"])
  })
  it("ignores plain numbers and bare section numbers", () => {
    expect(clauseNumbers("a 9.5 sq m room, Clause 12, 2.4 m wide")).toEqual([])
  })
})

describe("citedSources", () => {
  it("lists only sources whose clause the answer cites", () => {
    expect(citedSources("The rule is in Cl.12.2.2.", codes)).toEqual(["NBC 2016 Cl.12.2.2 - Habitable Rooms"])
  })
  it("recognises the usual written forms, with or without a space", () => {
    for (const text of ["(Cl.12.2.2)", "Cl. 12.2.2", "Clause 12.2.2,", "see 12.2.2."]) {
      expect(citedSources(text, codes)).toEqual(["NBC 2016 Cl.12.2.2 - Habitable Rooms"])
    }
  })
  it("does not match the tail of a longer number", () => {
    expect(citedSources("see Cl.3.12.2.2", codes)).toEqual([])
  })
  it("does not confuse 12.2.2 with 12.2.20", () => {
    expect(citedSources("see 12.2.20", codes)).toEqual([])
  })
})

describe("unverifiedClauses", () => {
  it("accepts clauses that appear in the sources or their text", () => {
    expect(unverifiedClauses("See Cl.12.2.2, Cl.12.2.3 and Cl.8.2.1.3", codes)).toEqual([])
  })
  it("flags clause numbers that were not in the passages", () => {
    expect(unverifiedClauses("Cl.12.2.2 says so, and Cl.7.7.1 adds more. Cl.7.7.1 again.", codes)).toEqual(["7.7.1"])
  })
  it("flags every clause when nothing was retrieved", () => {
    expect(unverifiedClauses("According to Cl.12.2.2", [])).toEqual(["12.2.2"])
  })
})

describe("displaySource", () => {
  it("removes the trailing category tag only", () => {
    expect(displaySource("NBC 2016 Cl.12.2.2 - Habitable Room Size [planning]")).toBe("NBC 2016 Cl.12.2.2 - Habitable Room Size")
    expect(displaySource("NBC 2016 Table 4 (Part 4) - Exit Capacity [structural]")).toBe("NBC 2016 Table 4 (Part 4) - Exit Capacity")
    expect(displaySource("NBC 2016 Cl.4.3 - Access Road")).toBe("NBC 2016 Cl.4.3 - Access Road")
  })
})