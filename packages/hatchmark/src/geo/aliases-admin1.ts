export type Admin1GeoId =
  | "canada-provinces"
  | "uk-nations"
  | "uk-regions"
  | "germany-states"
  | "france-regions"
  | "australia-states"
  | "india-states"
  | "brazil-states"
  | "mexico-states"
  | "japan-prefectures";

export interface Admin1Entry {
  /** ISO 3166-2 code, or the ITL code on uk-regions. */
  id: string;
  /** English display name. */
  name: string;
  /** Other codes: postal abbreviations and statistics-office codes. */
  codes: readonly string[];
  /** Other names: local, official, former and common forms. */
  names: readonly string[];
  /** Former ISO 3166-2 codes. */
  iso?: readonly string[];
}

export interface Admin1Table {
  /** Drawn regions, sorted by id. */
  regions: readonly Admin1Entry[];
  /** Regions that rows can name but the geography does not draw, sorted by id. */
  notDrawn: readonly Admin1Entry[];
}

const entry = (
  id: string,
  name: string,
  codes: readonly string[] = [],
  names: readonly string[] = [],
  iso?: readonly string[],
): Admin1Entry =>
  iso === undefined ? { id, name, codes, names } : { id, name, codes, names, iso };

const PREFECTURE_SUFFIX = { to: "都", do: "", fu: "府", ken: "県" } as const;

const prefecture = (
  code: string,
  name: string,
  kanji: string,
  kind: keyof typeof PREFECTURE_SUFFIX,
  names: readonly string[] = [],
): Admin1Entry => {
  const suffix = PREFECTURE_SUFFIX[kind];
  return entry(
    `JP-${code}`,
    name,
    [],
    [
      ...(kind === "do" ? [] : [`${name}-${kind}`, `${name} Prefecture`]),
      `${kanji}${suffix}`,
      ...(suffix === "" ? [] : [kanji]),
      ...names,
    ],
  );
};

const UK_NATIONS = {
  england: ["England", "E92000001"],
  scotland: ["Scotland", "S92000003"],
  wales: ["Wales", "W92000004"],
  northernIreland: ["Northern Ireland", "N92000002"],
} as const;

export const ADMIN1: Record<Admin1GeoId, Admin1Table> = {
  "canada-provinces": {
    regions: [
      entry("CA-AB", "Alberta", ["48"], ["Alta."]),
      entry("CA-BC", "British Columbia", ["59"], ["B.C.", "Colombie-Britannique"]),
      entry("CA-MB", "Manitoba", ["46"], ["Man."]),
      entry("CA-NB", "New Brunswick", ["13"], ["N.B.", "Nouveau-Brunswick"]),
      entry(
        "CA-NL",
        "Newfoundland and Labrador",
        ["10", "NF"],
        ["Newfoundland", "Nfld.", "N.L.", "Terre-Neuve-et-Labrador"],
      ),
      entry("CA-NS", "Nova Scotia", ["12"], ["N.S.", "Nouvelle-Écosse"]),
      entry(
        "CA-NT",
        "Northwest Territories",
        ["61", "NWT"],
        ["N.W.T.", "Territoires du Nord-Ouest"],
      ),
      entry("CA-NU", "Nunavut", ["62"], ["Nvt."]),
      entry("CA-ON", "Ontario", ["35"], ["Ont."]),
      entry("CA-PE", "Prince Edward Island", ["11", "PEI"], ["P.E.I.", "Île-du-Prince-Édouard"]),
      entry("CA-QC", "Quebec", ["24", "PQ"], ["Québec", "Que."]),
      entry("CA-SK", "Saskatchewan", ["47"], ["Sask."]),
      entry("CA-YT", "Yukon", ["60", "YK"], ["Yukon Territory", "Y.T."]),
    ],
    notDrawn: [],
  },
  "uk-nations": {
    regions: [
      entry("GB-ENG", "England", [UK_NATIONS.england[1]]),
      entry(
        "GB-NIR",
        "Northern Ireland",
        [UK_NATIONS.northernIreland[1], "NI", "UKN", "TLN"],
        ["N. Ireland"],
      ),
      entry("GB-SCT", "Scotland", [UK_NATIONS.scotland[1], "UKM", "TLM"], ["Alba"]),
      entry("GB-WLS", "Wales", [UK_NATIONS.wales[1], "UKL", "TLL"], ["Cymru"]),
    ],
    notDrawn: [],
  },
  "uk-regions": {
    regions: [
      entry(
        "TLC",
        "North East",
        ["E12000001", "UKC"],
        ["North East England", "North East (England)"],
      ),
      entry(
        "TLD",
        "North West",
        ["E12000002", "UKD"],
        ["North West England", "North West (England)"],
      ),
      entry(
        "TLE",
        "Yorkshire and The Humber",
        ["E12000003", "UKE"],
        ["Yorkshire and Humber", "Yorkshire & Humber", "Yorkshire"],
      ),
      entry("TLF", "East Midlands", ["E12000004", "UKF"], ["East Midlands (England)"]),
      entry("TLG", "West Midlands", ["E12000005", "UKG"], ["West Midlands (England)"]),
      entry("TLH", "East of England", ["E12000006", "UKH"], ["East", "Eastern", "East (England)"]),
      entry("TLI", "London", ["E12000007", "UKI"], ["Greater London"]),
      entry(
        "TLJ",
        "South East",
        ["E12000008", "UKJ"],
        ["South East England", "South East (England)"],
      ),
      entry(
        "TLK",
        "South West",
        ["E12000009", "UKK"],
        ["South West England", "South West (England)"],
      ),
      entry("TLL", "Wales", [UK_NATIONS.wales[1], "UKL"], ["Cymru"], ["GB-WLS"]),
      entry("TLM", "Scotland", [UK_NATIONS.scotland[1], "UKM"], ["Alba"], ["GB-SCT"]),
      entry(
        "TLN",
        "Northern Ireland",
        [UK_NATIONS.northernIreland[1], "UKN", "NI"],
        ["N. Ireland"],
        ["GB-NIR"],
      ),
    ],
    notDrawn: [],
  },
  "germany-states": {
    regions: [
      entry("DE-BB", "Brandenburg", ["12"]),
      entry("DE-BE", "Berlin", ["11"]),
      entry("DE-BW", "Baden-Württemberg", ["08"], ["Baden-Wuerttemberg"]),
      entry("DE-BY", "Bavaria", ["09"], ["Bayern", "Freistaat Bayern", "Free State of Bavaria"]),
      entry(
        "DE-HB",
        "Bremen",
        ["04"],
        ["Freie Hansestadt Bremen", "Free Hanseatic City of Bremen"],
      ),
      entry("DE-HE", "Hesse", ["06"], ["Hessen"]),
      entry("DE-HH", "Hamburg", ["02"], ["Freie und Hansestadt Hamburg"]),
      entry(
        "DE-MV",
        "Mecklenburg-Vorpommern",
        ["13"],
        ["Mecklenburg-Western Pomerania", "Mecklenburg-West Pomerania"],
      ),
      entry("DE-NI", "Lower Saxony", ["03"], ["Niedersachsen"]),
      entry("DE-NW", "North Rhine-Westphalia", ["05", "NRW"], ["Nordrhein-Westfalen"]),
      entry("DE-RP", "Rhineland-Palatinate", ["07"], ["Rheinland-Pfalz"]),
      entry("DE-SH", "Schleswig-Holstein", ["01"]),
      entry("DE-SL", "Saarland", ["10"]),
      entry("DE-SN", "Saxony", ["14"], ["Sachsen", "Freistaat Sachsen", "Free State of Saxony"]),
      entry("DE-ST", "Saxony-Anhalt", ["15"], ["Sachsen-Anhalt"]),
      entry(
        "DE-TH",
        "Thuringia",
        ["16"],
        ["Thüringen", "Thueringen", "Freistaat Thüringen", "Free State of Thuringia"],
      ),
    ],
    notDrawn: [],
  },
  "france-regions": {
    regions: [
      entry("FR-20R", "Corsica", ["94"], ["Corse", "Collectivité de Corse"], ["FR-COR", "FR-H"]),
      entry("FR-971", "Guadeloupe", ["01"], [], ["FR-GP"]),
      entry("FR-972", "Martinique", ["02"], [], ["FR-MQ"]),
      entry("FR-973", "French Guiana", ["03"], ["Guyane", "Guyane française"], ["FR-GF"]),
      entry("FR-974", "Réunion", ["04"], ["La Réunion"], ["FR-RE"]),
      entry("FR-976", "Mayotte", ["06"], [], ["FR-YT"]),
      entry("FR-ARA", "Auvergne-Rhône-Alpes", ["84"], ["Auvergne-Rhône-Alps"]),
      entry("FR-BFC", "Bourgogne-Franche-Comté", ["27"], ["Burgundy-Franche-Comté"]),
      entry("FR-BRE", "Brittany", ["53"], ["Bretagne"], ["FR-E"]),
      entry("FR-CVL", "Centre-Val de Loire", ["24"], ["Centre", "Centre-Loire Valley"], ["FR-F"]),
      entry("FR-GES", "Grand Est", ["44"], ["Grand-Est"]),
      entry("FR-HDF", "Hauts-de-France", ["32"]),
      entry("FR-IDF", "Île-de-France", ["11"], ["Paris Region"], ["FR-J"]),
      entry("FR-NAQ", "Nouvelle-Aquitaine", ["75"], ["New Aquitaine"]),
      entry("FR-NOR", "Normandy", ["28"], ["Normandie"]),
      entry("FR-OCC", "Occitania", ["76"], ["Occitanie"]),
      entry(
        "FR-PAC",
        "Provence-Alpes-Côte d'Azur",
        ["93"],
        ["PACA", "Région Sud", "Provence-Alpes-Côte-d'Azur"],
        ["FR-U"],
      ),
      entry("FR-PDL", "Pays de la Loire", ["52"], [], ["FR-R"]),
    ],
    notDrawn: [
      entry("21", "Champagne-Ardenne", [], [], ["FR-G"]),
      entry("22", "Picardy", [], ["Picardie"], ["FR-S"]),
      entry("23", "Upper Normandy", [], ["Haute-Normandie"], ["FR-Q"]),
      entry("25", "Lower Normandy", [], ["Basse-Normandie"], ["FR-P"]),
      entry("26", "Burgundy", [], ["Bourgogne"], ["FR-D"]),
      entry("31", "Nord-Pas-de-Calais", [], [], ["FR-O"]),
      entry("41", "Lorraine", [], [], ["FR-M"]),
      entry("42", "Alsace", [], [], ["FR-A"]),
      entry("43", "Franche-Comté", [], [], ["FR-I"]),
      entry("54", "Poitou-Charentes", [], [], ["FR-T"]),
      entry("72", "Aquitaine", [], [], ["FR-B"]),
      entry("73", "Midi-Pyrénées", [], [], ["FR-N"]),
      entry("74", "Limousin", [], [], ["FR-L"]),
      entry("82", "Rhône-Alpes", [], [], ["FR-V"]),
      entry("83", "Auvergne", [], [], ["FR-C"]),
      entry("91", "Languedoc-Roussillon", [], [], ["FR-K"]),
    ],
  },
  "australia-states": {
    regions: [
      entry("AU-ACT", "Australian Capital Territory", ["8"]),
      entry("AU-NSW", "New South Wales", ["1"], ["N.S.W."]),
      entry("AU-NT", "Northern Territory", ["7"], ["N.T."]),
      entry("AU-QLD", "Queensland", ["3"], ["Qld."]),
      entry("AU-SA", "South Australia", ["4"], ["S.A."]),
      entry("AU-TAS", "Tasmania", ["6"], ["Tas."]),
      entry("AU-VIC", "Victoria", ["2"], ["Vic."]),
      entry("AU-WA", "Western Australia", ["5"], ["W.A."]),
    ],
    notDrawn: [],
  },
  "india-states": {
    regions: [
      entry("IN-AN", "Andaman and Nicobar Islands", [], ["Andaman and Nicobar", "A&N Islands"]),
      entry("IN-AP", "Andhra Pradesh"),
      entry("IN-AR", "Arunachal Pradesh"),
      entry("IN-AS", "Assam"),
      entry("IN-BR", "Bihar"),
      entry("IN-CG", "Chhattisgarh", ["CT"], ["Chattisgarh", "Chhatisgarh"], ["IN-CT"]),
      entry("IN-CH", "Chandigarh"),
      entry(
        "IN-DH",
        "Dadra and Nagar Haveli and Daman and Diu",
        [],
        ["Dadra and Nagar Haveli and Diu and Daman", "DNHDD"],
      ),
      entry(
        "IN-DL",
        "Delhi",
        [],
        ["NCT of Delhi", "National Capital Territory of Delhi", "Delhi NCT", "New Delhi"],
      ),
      entry("IN-GA", "Goa"),
      entry("IN-GJ", "Gujarat"),
      entry("IN-HP", "Himachal Pradesh"),
      entry("IN-HR", "Haryana"),
      entry("IN-JH", "Jharkhand"),
      entry("IN-JK", "Jammu and Kashmir", [], ["J&K"]),
      entry("IN-KA", "Karnataka"),
      entry("IN-KL", "Kerala"),
      entry("IN-LA", "Ladakh"),
      entry("IN-LD", "Lakshadweep"),
      entry("IN-MH", "Maharashtra"),
      entry("IN-ML", "Meghalaya"),
      entry("IN-MN", "Manipur"),
      entry("IN-MP", "Madhya Pradesh"),
      entry("IN-MZ", "Mizoram"),
      entry("IN-NL", "Nagaland"),
      entry("IN-OD", "Odisha", ["OR"], ["Orissa"], ["IN-OR"]),
      entry("IN-PB", "Punjab"),
      entry("IN-PY", "Puducherry", [], ["Pondicherry"]),
      entry("IN-RJ", "Rajasthan"),
      entry("IN-SK", "Sikkim"),
      entry("IN-TN", "Tamil Nadu"),
      entry("IN-TR", "Tripura"),
      entry("IN-TS", "Telangana", ["TG"], [], ["IN-TG"]),
      entry("IN-UK", "Uttarakhand", ["UT"], ["Uttaranchal"], ["IN-UT"]),
      entry("IN-UP", "Uttar Pradesh"),
      entry("IN-WB", "West Bengal"),
    ],
    notDrawn: [
      entry("IN-DD", "Daman and Diu", [], ["Diu and Daman"]),
      entry("IN-DN", "Dadra and Nagar Haveli"),
    ],
  },
  "brazil-states": {
    regions: [
      entry("BR-AC", "Acre", ["12"]),
      entry("BR-AL", "Alagoas", ["27"]),
      entry("BR-AM", "Amazonas", ["13"]),
      entry("BR-AP", "Amapá", ["16"]),
      entry("BR-BA", "Bahia", ["29"]),
      entry("BR-CE", "Ceará", ["23"]),
      entry("BR-DF", "Federal District", ["53"], ["Distrito Federal"]),
      entry("BR-ES", "Espírito Santo", ["32"]),
      entry("BR-GO", "Goiás", ["52"]),
      entry("BR-MA", "Maranhão", ["21"]),
      entry("BR-MG", "Minas Gerais", ["31"]),
      entry("BR-MS", "Mato Grosso do Sul", ["50"]),
      entry("BR-MT", "Mato Grosso", ["51"]),
      entry("BR-PA", "Pará", ["15"]),
      entry("BR-PB", "Paraíba", ["25"]),
      entry("BR-PE", "Pernambuco", ["26"]),
      entry("BR-PI", "Piauí", ["22"]),
      entry("BR-PR", "Paraná", ["41"]),
      entry("BR-RJ", "Rio de Janeiro", ["33"]),
      entry("BR-RN", "Rio Grande do Norte", ["24"]),
      entry("BR-RO", "Rondônia", ["11"]),
      entry("BR-RR", "Roraima", ["14"]),
      entry("BR-RS", "Rio Grande do Sul", ["43"]),
      entry("BR-SC", "Santa Catarina", ["42"]),
      entry("BR-SE", "Sergipe", ["28"]),
      entry("BR-SP", "São Paulo", ["35"]),
      entry("BR-TO", "Tocantins", ["17"]),
    ],
    notDrawn: [],
  },
  "mexico-states": {
    regions: [
      entry("MX-AGU", "Aguascalientes", ["01"]),
      entry("MX-BCN", "Baja California", ["02", "BC"], ["Baja California Norte"]),
      entry("MX-BCS", "Baja California Sur", ["03"]),
      entry("MX-CAM", "Campeche", ["04"]),
      entry("MX-CHH", "Chihuahua", ["08"]),
      entry("MX-CHP", "Chiapas", ["07"]),
      entry(
        "MX-CMX",
        "Mexico City",
        ["09", "CDMX", "DF"],
        ["Ciudad de México", "Distrito Federal", "D.F."],
        ["MX-DIF"],
      ),
      entry("MX-COA", "Coahuila", ["05"], ["Coahuila de Zaragoza"]),
      entry("MX-COL", "Colima", ["06"]),
      entry("MX-DUR", "Durango", ["10"]),
      entry("MX-GRO", "Guerrero", ["12"]),
      entry("MX-GUA", "Guanajuato", ["11"]),
      entry("MX-HID", "Hidalgo", ["13"]),
      entry("MX-JAL", "Jalisco", ["14"]),
      entry(
        "MX-MEX",
        "State of Mexico",
        ["15", "EDOMEX"],
        ["México", "Estado de México", "Mexico State"],
      ),
      entry("MX-MIC", "Michoacán", ["16"], ["Michoacán de Ocampo"]),
      entry("MX-MOR", "Morelos", ["17"]),
      entry("MX-NAY", "Nayarit", ["18"]),
      entry("MX-NLE", "Nuevo León", ["19", "NL"]),
      entry("MX-OAX", "Oaxaca", ["20"]),
      entry("MX-PUE", "Puebla", ["21"]),
      entry("MX-QUE", "Querétaro", ["22"], ["Querétaro de Arteaga"]),
      entry("MX-ROO", "Quintana Roo", ["23"]),
      entry("MX-SIN", "Sinaloa", ["25"]),
      entry("MX-SLP", "San Luis Potosí", ["24"]),
      entry("MX-SON", "Sonora", ["26"]),
      entry("MX-TAB", "Tabasco", ["27"]),
      entry("MX-TAM", "Tamaulipas", ["28"]),
      entry("MX-TLA", "Tlaxcala", ["29"]),
      entry("MX-VER", "Veracruz", ["30"], ["Veracruz de Ignacio de la Llave"]),
      entry("MX-YUC", "Yucatán", ["31"]),
      entry("MX-ZAC", "Zacatecas", ["32"]),
    ],
    notDrawn: [],
  },
  "japan-prefectures": {
    regions: [
      prefecture("01", "Hokkaido", "北海道", "do"),
      prefecture("02", "Aomori", "青森", "ken"),
      prefecture("03", "Iwate", "岩手", "ken"),
      prefecture("04", "Miyagi", "宮城", "ken"),
      prefecture("05", "Akita", "秋田", "ken"),
      prefecture("06", "Yamagata", "山形", "ken"),
      prefecture("07", "Fukushima", "福島", "ken"),
      prefecture("08", "Ibaraki", "茨城", "ken"),
      prefecture("09", "Tochigi", "栃木", "ken"),
      prefecture("10", "Gunma", "群馬", "ken", ["Gumma"]),
      prefecture("11", "Saitama", "埼玉", "ken"),
      prefecture("12", "Chiba", "千葉", "ken"),
      prefecture("13", "Tokyo", "東京", "to", ["Tokyo Metropolis"]),
      prefecture("14", "Kanagawa", "神奈川", "ken"),
      prefecture("15", "Niigata", "新潟", "ken"),
      prefecture("16", "Toyama", "富山", "ken"),
      prefecture("17", "Ishikawa", "石川", "ken"),
      prefecture("18", "Fukui", "福井", "ken"),
      prefecture("19", "Yamanashi", "山梨", "ken"),
      prefecture("20", "Nagano", "長野", "ken"),
      prefecture("21", "Gifu", "岐阜", "ken"),
      prefecture("22", "Shizuoka", "静岡", "ken"),
      prefecture("23", "Aichi", "愛知", "ken"),
      prefecture("24", "Mie", "三重", "ken"),
      prefecture("25", "Shiga", "滋賀", "ken"),
      prefecture("26", "Kyoto", "京都", "fu"),
      prefecture("27", "Osaka", "大阪", "fu"),
      prefecture("28", "Hyogo", "兵庫", "ken"),
      prefecture("29", "Nara", "奈良", "ken"),
      prefecture("30", "Wakayama", "和歌山", "ken"),
      prefecture("31", "Tottori", "鳥取", "ken"),
      prefecture("32", "Shimane", "島根", "ken"),
      prefecture("33", "Okayama", "岡山", "ken"),
      prefecture("34", "Hiroshima", "広島", "ken"),
      prefecture("35", "Yamaguchi", "山口", "ken"),
      prefecture("36", "Tokushima", "徳島", "ken"),
      prefecture("37", "Kagawa", "香川", "ken"),
      prefecture("38", "Ehime", "愛媛", "ken"),
      prefecture("39", "Kochi", "高知", "ken"),
      prefecture("40", "Fukuoka", "福岡", "ken"),
      prefecture("41", "Saga", "佐賀", "ken"),
      prefecture("42", "Nagasaki", "長崎", "ken"),
      prefecture("43", "Kumamoto", "熊本", "ken"),
      prefecture("44", "Oita", "大分", "ken"),
      prefecture("45", "Miyazaki", "宮崎", "ken"),
      prefecture("46", "Kagoshima", "鹿児島", "ken"),
      prefecture("47", "Okinawa", "沖縄", "ken"),
    ],
    notDrawn: [],
  },
};
