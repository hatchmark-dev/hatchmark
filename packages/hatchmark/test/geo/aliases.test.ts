import { US_STATE_ENTRIES } from "@hatchmark/render/geo/aliases-us.js";
import { US_COUNTIES } from "@hatchmark/render/geo/us-counties.js";
import { describe, expect, it } from "vitest";
import {
  ambiguousRegionAliases,
  type GeoId,
  matchRegion,
  normalizeRegionKey,
  notDrawnIds,
  regionAliases,
  regionName,
} from "../../src/geo/aliases.js";
import { ADMIN1, type Admin1GeoId } from "../../src/geo/aliases-admin1.js";
import { WORLD_ALIASES } from "../../src/geo/aliases-world.js";
import { GEOGRAPHY_DATA } from "../../src/geo/index.js";
import { WORLD_COUNTRY_ENTRIES } from "../../src/geo/world-codes.js";

const idOf = (geo: GeoId, raw: string | number) => {
  const m = matchRegion(geo, raw);
  return m.kind === "matched" || m.kind === "not_drawn" ? m.id : m.kind;
};

describe("normalizeRegionKey", () => {
  it.each([
    ["  Côte d’Ivoire ", "cote d ivoire"],
    ["CÔTE-D'IVOIRE", "cote d ivoire"],
    ["Bosnia & Herzegovina", "bosnia and herzegovina"],
    ["Wash. D.C.", "wash d c"],
    ["006", "6"],
    ["0", "0"],
    ["000", "0"],
    ["06.0", "6"],
    ["6.5", "6.5"],
    ["Straße", "strasse"],
    ["Łódź", "lodz"],
    ["Ｆｒａｎｃｅ", "france"],
    ["ﬁnland", "finland"],
    ["İstanbul", "istanbul"],
  ])("%j → %j", (raw, key) => {
    expect(normalizeRegionKey(raw)).toBe(key);
  });

  it("reads numbers and booleans through their string form", () => {
    expect(normalizeRegionKey(6)).toBe("6");
    expect(normalizeRegionKey(840)).toBe("840");
    expect(normalizeRegionKey(true)).toBe("true");
  });

  it("joins a code only from ASCII digits with an optional zero fraction", () => {
    for (const raw of ["6", "06", " 06 ", "06.0", "06.00", "\t6\n", 6])
      expect(matchRegion("us-states", raw), JSON.stringify(raw)).toEqual({
        kind: "matched",
        id: "CA",
        by: "fips",
      });
  });

  it("keeps every other value without letters out of the codes", () => {
    for (const raw of [
      "-6",
      "-06",
      "-6.0",
      " -06 ",
      " -6",
      "+6",
      "+06.0",
      "'-6'",
      "- 6",
      "+ 6",
      " - 6 ",
      "\u22126",
      "\u221206",
      "\u20136",
      "(6)",
      "6-",
      "6 -",
      "6.5",
      "-\uff10\uff16",
      "\uff0d06",
      "\uff0b6",
      "\uff16",
      "\uff10\uff16",
      "\u00a06",
      -6,
      -840,
    ])
      expect(
        matchRegion(raw === -840 ? "world-countries" : "us-states", raw).kind,
        String(raw),
      ).toBe("unmatched");
  });
});

const ADMIN1_GEOS = Object.keys(ADMIN1) as Admin1GeoId[];

describe.each(["us-states", "us-counties", "world-countries", ...ADMIN1_GEOS] as const)(
  "aliases of %s",
  (geo) => {
    const geography = GEOGRAPHY_DATA[geo];

    it("reach every drawn region by its id and its name", () => {
      for (const region of geography.regions) {
        expect(matchRegion(geo, region.id)).toMatchObject({ kind: "matched", id: region.id });
        expect(idOf(geo, region.name)).toBe(region.id);
        expect(idOf(geo, region.name.toUpperCase())).toBe(region.id);
        expect(regionName(geo, region.id)).toBe(region.name);
      }
    });

    it("report every not-drawn region as not drawn, with its name", () => {
      expect(notDrawnIds(geo)).toEqual(geography.notDrawn.map((n) => n.id));
      for (const { id, name } of geography.notDrawn) {
        expect(matchRegion(geo, id)).toEqual({ kind: "not_drawn", id, name });
        expect(matchRegion(geo, name)).toEqual({ kind: "not_drawn", id, name });
        expect(regionName(geo, id)).toBe(name);
      }
    });

    it("map each normalized alias to one id, and keep ambiguous ones out", () => {
      const aliases = regionAliases(geo);
      expect(new Set(aliases.map(([key]) => key)).size).toBe(aliases.length);
      const ids = new Set([...geography.regions.map((r) => r.id), ...notDrawnIds(geo)]);
      for (const [key, id] of aliases) {
        expect(ids.has(id), key).toBe(true);
        expect(normalizeRegionKey(key)).toBe(key);
      }
      for (const [key, candidates] of ambiguousRegionAliases(geo)) {
        expect(aliases.some(([k]) => k === key)).toBe(false);
        expect(matchRegion(geo, key)).toEqual({ kind: "ambiguous", candidates: [...candidates] });
        expect(candidates.length).toBeGreaterThan(1);
      }
    });

    it("match null and empty input to nothing", () => {
      expect(matchRegion(geo, null)).toEqual({ kind: "unmatched", suggestions: [] });
      expect(matchRegion(geo, "")).toEqual({ kind: "unmatched", suggestions: [] });
      expect(matchRegion(geo, " - ")).toEqual({ kind: "unmatched", suggestions: [] });
    });
  },
);

describe("country aliases", () => {
  it.each([
    ["canada-provinces", "Québec", "CA-QC"],
    ["canada-provinces", "Quebec", "CA-QC"],
    ["canada-provinces", "QC", "CA-QC"],
    ["canada-provinces", "PQ", "CA-QC"],
    ["canada-provinces", "CA-ON", "CA-ON"],
    ["canada-provinces", "35", "CA-ON"],
    ["canada-provinces", "P.E.I.", "CA-PE"],
    ["canada-provinces", "Newfoundland", "CA-NL"],
    ["canada-provinces", "Colombie-Britannique", "CA-BC"],
    ["uk-nations", "England", "GB-ENG"],
    ["uk-nations", "GB-SCT", "GB-SCT"],
    ["uk-nations", "W92000004", "GB-WLS"],
    ["uk-nations", "Cymru", "GB-WLS"],
    ["uk-nations", "NIR", "GB-NIR"],
    ["uk-regions", "London", "TLI"],
    ["uk-regions", "UKI", "TLI"],
    ["uk-regions", "E12000007", "TLI"],
    ["uk-regions", "Yorkshire and The Humber", "TLE"],
    ["uk-regions", "East of England", "TLH"],
    ["uk-regions", "North East (England)", "TLC"],
    ["uk-regions", "Scotland", "TLM"],
    ["uk-regions", "GB-WLS", "TLL"],
    ["germany-states", "Bayern", "DE-BY"],
    ["germany-states", "Bavaria", "DE-BY"],
    ["germany-states", "BY", "DE-BY"],
    ["germany-states", "09", "DE-BY"],
    ["germany-states", 9, "DE-BY"],
    ["germany-states", "Nordrhein-Westfalen", "DE-NW"],
    ["germany-states", "NRW", "DE-NW"],
    ["germany-states", "Baden-Wuerttemberg", "DE-BW"],
    ["germany-states", "Thüringen", "DE-TH"],
    ["france-regions", "Île-de-France", "FR-IDF"],
    ["france-regions", "ile de france", "FR-IDF"],
    ["france-regions", "IDF", "FR-IDF"],
    ["france-regions", "11", "FR-IDF"],
    ["france-regions", "Bretagne", "FR-BRE"],
    ["france-regions", "Corse", "FR-20R"],
    ["france-regions", "FR-COR", "FR-20R"],
    ["france-regions", "La Réunion", "FR-974"],
    ["france-regions", "974", "FR-974"],
    ["france-regions", "Guyane", "FR-973"],
    ["france-regions", "PACA", "FR-PAC"],
    ["australia-states", "NSW", "AU-NSW"],
    ["australia-states", "Vic.", "AU-VIC"],
    ["australia-states", "1", "AU-NSW"],
    ["india-states", "NCT of Delhi", "IN-DL"],
    ["india-states", "National Capital Territory of Delhi", "IN-DL"],
    ["india-states", "Orissa", "IN-OD"],
    ["india-states", "IN-OR", "IN-OD"],
    ["india-states", "IN-TG", "IN-TS"],
    ["india-states", "Telangana", "IN-TS"],
    ["india-states", "Uttaranchal", "IN-UK"],
    ["india-states", "Pondicherry", "IN-PY"],
    ["india-states", "Jammu & Kashmir", "IN-JK"],
    ["brazil-states", "Sao Paulo", "BR-SP"],
    ["brazil-states", "SP", "BR-SP"],
    ["brazil-states", "35", "BR-SP"],
    ["brazil-states", "Distrito Federal", "BR-DF"],
    ["mexico-states", "Ciudad de México", "MX-CMX"],
    ["mexico-states", "CDMX", "MX-CMX"],
    ["mexico-states", "Distrito Federal", "MX-CMX"],
    ["mexico-states", "MX-DIF", "MX-CMX"],
    ["mexico-states", "México", "MX-MEX"],
    ["mexico-states", "Estado de México", "MX-MEX"],
    ["mexico-states", "Veracruz de Ignacio de la Llave", "MX-VER"],
    ["mexico-states", "Nuevo Leon", "MX-NLE"],
    ["japan-prefectures", "Aichi", "JP-23"],
    ["japan-prefectures", "Aichi-ken", "JP-23"],
    ["japan-prefectures", "Aichi Prefecture", "JP-23"],
    ["japan-prefectures", "愛知県", "JP-23"],
    ["japan-prefectures", "愛知", "JP-23"],
    ["japan-prefectures", "Tōkyō", "JP-13"],
    ["japan-prefectures", "Tokyo-to", "JP-13"],
    ["japan-prefectures", "東京都", "JP-13"],
    ["japan-prefectures", "Ōsaka-fu", "JP-27"],
    ["japan-prefectures", "Hokkaidō", "JP-01"],
    ["japan-prefectures", "北海道", "JP-01"],
    ["japan-prefectures", "13", "JP-13"],
    ["japan-prefectures", 1, "JP-01"],
  ] as const)("%s: %j → %s", (geo, raw, id) => {
    expect(matchRegion(geo, raw)).toMatchObject({ kind: "matched", id });
  });

  it.each([
    ["france-regions", "Alsace", "42"],
    ["france-regions", "Rhône-Alpes", "82"],
    ["france-regions", "Nord-Pas-de-Calais", "31"],
    ["india-states", "Daman and Diu", "IN-DD"],
    ["india-states", "IN-DN", "IN-DN"],
  ] as const)("%s: %j is the former region %s, not drawn", (geo, raw, id) => {
    expect(matchRegion(geo, raw)).toMatchObject({ kind: "not_drawn", id });
  });

  it.each([
    ["germany-states", "Westfalen"],
    ["canada-provinces", "Canada"],
    ["uk-nations", "United Kingdom"],
    ["uk-nations", "London"],
    ["japan-prefectures", "Edo"],
  ] as const)("%s: %j matches nothing", (geo, raw) => {
    expect(matchRegion(geo, raw).kind).toBe("unmatched");
  });

  it("suggests the closest region for a typo", () => {
    expect(matchRegion("canada-provinces", "Saskatchewen")).toEqual({
      kind: "unmatched",
      suggestions: ["CA-SK"],
    });
    expect(matchRegion("brazil-states", "Pernambuko")).toEqual({
      kind: "unmatched",
      suggestions: ["BR-PE"],
    });
  });
});

describe("us-states aliases", () => {
  it("cover USPS, FIPS with and without the zero, ISO 3166-2 and names", () => {
    for (const s of US_STATE_ENTRIES) {
      expect(matchRegion("us-states", s.usps)).toMatchObject({ id: s.usps });
      expect(matchRegion("us-states", s.fips)).toMatchObject({ id: s.usps });
      expect(matchRegion("us-states", Number(s.fips))).toMatchObject({ id: s.usps });
      expect(matchRegion("us-states", `US-${s.usps}`)).toMatchObject({ id: s.usps });
      for (const alias of s.aliases) expect(idOf("us-states", alias), alias).toBe(s.usps);
    }
    expect(matchRegion("us-states", "ca")).toEqual({ kind: "matched", id: "CA", by: "usps" });
    expect(matchRegion("us-states", "06")).toEqual({ kind: "matched", id: "CA", by: "fips" });
    expect(matchRegion("us-states", 6)).toEqual({ kind: "matched", id: "CA", by: "fips" });
    expect(matchRegion("us-states", "6.0")).toEqual({ kind: "matched", id: "CA", by: "fips" });
    expect(matchRegion("us-states", "us-ca")).toEqual({
      kind: "matched",
      id: "CA",
      by: "iso3166-2",
    });
    expect(matchRegion("us-states", "California")).toEqual({
      kind: "matched",
      id: "CA",
      by: "name",
    });
  });

  it.each([
    ["Calif.", "CA"],
    ["Mass.", "MA"],
    ["Wash. D.C.", "DC"],
    ["Washington DC", "DC"],
    ["Washington, D.C.", "DC"],
    ["District of Columbia", "DC"],
    ["D.C.", "DC"],
    ["DC", "DC"],
    ["11", "DC"],
    ["Washington", "WA"],
    ["Wash.", "WA"],
    ["N.Y.", "NY"],
    ["W.Va.", "WV"],
    ["Puerto Rico", "PR"],
    ["72", "PR"],
    ["US-PR", "PR"],
  ])("%j → %s", (raw, id) => {
    expect(matchRegion("us-states", raw)).toMatchObject({ kind: "matched", id });
  });

  it.each([
    ["Guam", "GU"],
    ["66", "GU"],
    ["U.S. Virgin Islands", "VI"],
    ["Virgin Islands", "VI"],
    ["78", "VI"],
    ["American Samoa", "AS"],
    ["60", "AS"],
    ["Northern Mariana Islands", "MP"],
    ["CNMI", "MP"],
    ["69", "MP"],
  ])("%j is the territory %s, not drawn", (raw, id) => {
    expect(matchRegion("us-states", raw)).toMatchObject({ kind: "not_drawn", id });
  });

  it("keeps half names ambiguous", () => {
    expect(matchRegion("us-states", "Carolina")).toEqual({
      kind: "ambiguous",
      candidates: ["NC", "SC"],
    });
    expect(matchRegion("us-states", "Dakota")).toEqual({
      kind: "ambiguous",
      candidates: ["ND", "SD"],
    });
  });

  it("suggests the closest state for a typo", () => {
    expect(matchRegion("us-states", "Calfornia")).toEqual({
      kind: "unmatched",
      suggestions: ["CA"],
    });
    expect(matchRegion("us-states", "Nwe York")).toEqual({
      kind: "unmatched",
      suggestions: ["NY"],
    });
    expect(matchRegion("us-states", "Atlantis")).toEqual({ kind: "unmatched", suggestions: [] });
  });
});

describe("us-counties aliases", () => {
  it.each([
    ["06037", "06037"],
    ["6037", "06037"],
    [6037, "06037"],
    ["06037.0", "06037"],
    ["Los Angeles County, CA", "06037"],
    ["los angeles county ca", "06037"],
    ["Los Angeles, CA", "06037"],
    ["Los Angeles County, California", "06037"],
    ["Cook County, Illinois", "17031"],
    ["St. Louis County, MO", "29189"],
    ["Saint Louis County, MO", "29189"],
    ["St. Louis city, MO", "29510"],
    ["Ste. Genevieve County, MO", "29186"],
    ["Sainte Genevieve, MO", "29186"],
    ["Doña Ana County, NM", "35013"],
    ["Dona Ana, NM", "35013"],
    ["Orleans Parish, LA", "22071"],
    ["Anchorage Municipality, AK", "02020"],
    ["Mayagüez Municipio, PR", "72097"],
    ["District of Columbia, DC", "11001"],
    ["Capitol Planning Region, CT", "09110"],
    ["Kusilvak Census Area, AK", "02158"],
    ["Fairfax County, VA", "51059"],
    ["Fairfax city, VA", "51600"],
  ])("matches %j to %s", (raw, id) => {
    expect(idOf("us-counties", raw)).toBe(id);
  });

  it("draws every county and county equivalent of the 50 states, DC and Puerto Rico", () => {
    expect(US_COUNTIES.regions).toHaveLength(3222);
    expect(US_COUNTIES.regions.every((r) => /^[0-9]{5}$/.test(r.id))).toBe(true);
    const states = new Set(US_COUNTIES.regions.map((r) => r.name.slice(-2)));
    expect(states.size).toBe(52);
    expect([...states].filter((s) => !US_STATE_ENTRIES.some((e) => e.usps === s))).toEqual([]);
  });

  it("reports counties retired since 2010 as not drawn, not unmatched", () => {
    for (const raw of ["09001", "Fairfield County, CT", "02261", "46113", "Shannon County, SD"])
      expect(matchRegion("us-counties", raw).kind, raw).toBe("not_drawn");
  });

  it("keeps a name shared by a county and a city of one state ambiguous", () => {
    expect(matchRegion("us-counties", "Fairfax, VA")).toEqual({
      kind: "ambiguous",
      candidates: ["51059", "51600"],
    });
    expect(matchRegion("us-counties", "Baltimore, MD")).toEqual({
      kind: "ambiguous",
      candidates: ["24005", "24510"],
    });
  });

  it("never matches a county name without its state, or a state code", () => {
    for (const raw of ["Los Angeles County", "Washington County", "Los Angeles", "CA", "06", "6"])
      expect(matchRegion("us-counties", raw).kind, raw).toBe("unmatched");
  });

  it("suggests the closest county in the same state for a typo", () => {
    const typo = (raw: string) => {
      const m = matchRegion("us-counties", raw);
      return m.kind === "unmatched" ? m.suggestions[0] : m.kind;
    };
    expect(typo("Los Angelos County, CA")).toBe("06037");
    expect(typo("Cook Couny, IL")).toBe("17031");
    expect(typo("Los Angelos County")).toBeUndefined();
  });
});

describe("world-countries aliases", () => {
  it("cover ISO alpha-2, alpha-3 and numeric codes, with and without leading zeros", () => {
    for (const c of WORLD_COUNTRY_ENTRIES) {
      expect(idOf("world-countries", c.id)).toBe(c.id);
      if (c.iso2) expect(matchRegion("world-countries", c.iso2)).toMatchObject({ id: c.id });
      if (c.numeric) {
        expect(matchRegion("world-countries", c.numeric)).toMatchObject({ id: c.id });
        expect(matchRegion("world-countries", Number(c.numeric))).toMatchObject({ id: c.id });
      }
    }
    expect(matchRegion("world-countries", "US")).toEqual({
      kind: "matched",
      id: "USA",
      by: "iso2",
    });
    expect(matchRegion("world-countries", "usa")).toEqual({
      kind: "matched",
      id: "USA",
      by: "iso3",
    });
    expect(matchRegion("world-countries", "840")).toEqual({
      kind: "matched",
      id: "USA",
      by: "numeric",
    });
    expect(matchRegion("world-countries", "004")).toEqual({
      kind: "matched",
      id: "AFG",
      by: "numeric",
    });
    expect(matchRegion("world-countries", 4)).toEqual({
      kind: "matched",
      id: "AFG",
      by: "numeric",
    });
    expect(matchRegion("world-countries", "FR")).toMatchObject({ id: "FRA" });
    expect(matchRegion("world-countries", "NO")).toMatchObject({ id: "NOR" });
    expect(matchRegion("world-countries", "250")).toMatchObject({ id: "FRA" });
  });

  it("reaches every hand-written alias", () => {
    for (const [id, aliases] of Object.entries(WORLD_ALIASES)) {
      for (const alias of aliases) expect(idOf("world-countries", alias), alias).toBe(id);
    }
  });

  it.each([
    ["USA", "USA"],
    ["U.S.", "USA"],
    ["United States of America", "USA"],
    ["UK", "GBR"],
    ["Great Britain", "GBR"],
    ["Britain", "GBR"],
    ["Russia", "RUS"],
    ["Russian Federation", "RUS"],
    ["South Korea", "KOR"],
    ["Korea, Rep.", "KOR"],
    ["Republic of Korea", "KOR"],
    ["North Korea", "PRK"],
    ["Korea, Dem. People's Rep.", "PRK"],
    ["Czech Republic", "CZE"],
    ["Czechia", "CZE"],
    ["Turkey", "TUR"],
    ["Türkiye", "TUR"],
    ["Ivory Coast", "CIV"],
    ["Côte d'Ivoire", "CIV"],
    ["Cote d'Ivoire", "CIV"],
    ["Eswatini", "SWZ"],
    ["Swaziland", "SWZ"],
    ["Burma", "MMR"],
    ["Myanmar", "MMR"],
    ["North Macedonia", "MKD"],
    ["Macedonia", "MKD"],
    ["Cabo Verde", "CPV"],
    ["Cape Verde", "CPV"],
    ["Vatican", "VAT"],
    ["Holy See", "VAT"],
    ["Iran, Islamic Rep.", "IRN"],
    ["Egypt, Arab Rep.", "EGY"],
    ["Venezuela, RB", "VEN"],
    ["Yemen, Rep.", "YEM"],
    ["Lao PDR", "LAO"],
    ["Laos", "LAO"],
    ["Viet Nam", "VNM"],
    ["Vietnam", "VNM"],
    ["Syria", "SYR"],
    ["Syrian Arab Republic", "SYR"],
    ["Taiwan", "TWN"],
    ["Taiwan, China", "TWN"],
    ["Hong Kong SAR, China", "HKG"],
    ["China, Hong Kong SAR", "HKG"],
    ["China, Macao SAR", "MAC"],
    ["Svalbard", "SJM"],
    ["Pitcairn", "PCN"],
    ["Saint Helena, Ascension and Tristan da Cunha", "SHN"],
    ["US Virgin Islands", "VIR"],
    ["Turks and Caicos", "TCA"],
    ["Bonaire", "BES"],
    ["Kyrgyz Republic", "KGZ"],
    ["Slovak Republic", "SVK"],
    ["Gambia, The", "GMB"],
    ["Bahamas, The", "BHS"],
    ["Micronesia, Fed. Sts.", "FSM"],
    ["Brunei Darussalam", "BRN"],
    ["Tanzania", "TZA"],
    ["Bolivia", "BOL"],
    ["Moldova", "MDA"],
    ["Palestine", "PSE"],
    ["West Bank and Gaza", "PSE"],
    ["DRC", "COD"],
    ["DR Congo", "COD"],
    ["Congo, Dem. Rep.", "COD"],
    ["Congo, Rep.", "COG"],
    ["Republic of the Congo", "COG"],
    ["East Timor", "TLS"],
    ["Timor-Leste", "TLS"],
    ["UAE", "ARE"],
    ["Netherlands", "NLD"],
    ["Western Sahara", "ESH"],
    ["South Sudan", "SSD"],
    ["Sudan", "SDN"],
    ["Guinea", "GIN"],
    ["Singapore", "SGP"],
    ["Malta", "MLT"],
    ["Andorra", "AND"],
    ["Bahrain", "BHR"],
    ["Antarctica", "ATA"],
  ])("%j → %s", (raw, id) => {
    expect(idOf("world-countries", raw)).toBe(id);
  });

  it.each([
    ["Kosovo", "KOS"],
    ["XK", "KOS"],
    ["XKX", "KOS"],
    ["KOS", "KOS"],
    ["Northern Cyprus", "CYN"],
    ["N. Cyprus", "CYN"],
    ["Turkish Republic of Northern Cyprus", "CYN"],
    ["CYN", "CYN"],
    ["Somaliland", "SOL"],
    ["SOL", "SOL"],
  ])("%j → %s, drawn without an ISO code", (raw, id) => {
    expect(matchRegion("world-countries", raw)).toMatchObject({ kind: "matched", id });
  });

  it("does not match the Netherlands by Holland", () => {
    expect(matchRegion("world-countries", "Holland").kind).toBe("unmatched");
  });

  it("lists only Antarctica as not drawn and matches the countries drawn as dots", () => {
    expect([...notDrawnIds("world-countries")]).toEqual(["ATA"]);
    expect(matchRegion("world-countries", "Antarctica").kind).toBe("not_drawn");
    for (const id of ["SGP", "MLT", "AND", "HKG", "BHR", "GUM", "VIR", "REU", "BVT", "SGS", "HMD"])
      expect(matchRegion("world-countries", id)).toMatchObject({ kind: "matched", id });
  });

  it("keeps ambiguous names unmapped", () => {
    expect([...ambiguousRegionAliases("world-countries")]).toEqual([
      ["congo", ["COD", "COG"]],
      ["korea", ["KOR", "PRK"]],
      ["virgin islands", ["VGB", "VIR"]],
    ]);
    expect(matchRegion("world-countries", "CONGO")).toEqual({
      kind: "ambiguous",
      candidates: ["COD", "COG"],
    });
  });

  it("suggests the closest country for a typo", () => {
    expect(matchRegion("world-countries", "Germny")).toEqual({
      kind: "unmatched",
      suggestions: ["DEU"],
    });
    expect(matchRegion("world-countries", "Untied States")).toMatchObject({
      suggestions: ["USA"],
    });
  });
});
